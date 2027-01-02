/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：停机后按上轮已结算的双端证据恢复本机选择。没有远程动作，不解锁或重开运行。
 */
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { writeFileSync } from "node:fs";
import { checkedBytes, directory, inspect } from "../native/files.ts";
import { guard } from "./lab.ts";
import { openLabStore } from "./lab-storage.ts";
import { writerJournal } from "./managed-writer-journal.ts";
import type { ManagedWriter, WriterHost } from "./managed-writer.ts";
import { verifyWriterRelease } from "./managed-writer-release.ts";
import { readRetained } from "./desktop-retained.ts";
import {
  candidateId,
  verifyLabOperation,
  verifyLabReceipt,
  type LabPolicy,
  type SignedLabRecord
} from "./lab-admission.ts";
import { reservationFor, resultHash } from "./lab-reservation.ts";
import { verifiedCleanup, type CleanupEvidence } from "./lab-soak.ts";

interface History {
  stage: Uint8Array;
  collect: Uint8Array;
  cleanup: CleanupEvidence;
  query: Uint8Array;
  outcome: SignedLabRecord;
  failed: Uint8Array;
}
interface LocalState {
  policy: LabPolicy;
  stopped: boolean;
  active: number;
  unresolved: number;
  running: number;
  sequence: number;
  request: string;
  previous: string;
  started: boolean;
}
type Observe = () => Pick<LocalState, "policy" | "stopped" | "running" | "active" | "unresolved">;
type LocalReader = () => LocalState;

// sequence 是已扣的本轮序号。两边各从本机持久记录重读，禁止用控制端给出的轮序代替。
function validate(current: LocalState, history: History) {
  const { policy, sequence } = current;
  guard(
    Object.is(current.stopped, true) &&
      current.running === 0 &&
      current.active === 0 &&
      current.unresolved === 0 &&
      Object.is(current.started, false)
  );
  guard(Number.isSafeInteger(sequence) && sequence >= 2 && sequence <= 48);
  const before = verifyLabOperation(policy, history.stage);
  const next = verifyLabOperation(policy, history.failed);
  const query = verifyLabOperation(policy, history.query);
  guard(before.action === "stage" && next.action === "stage" && query.action === "query");
  guard(before.claim.scenario === "workbench" && next.claim.scenario === "workbench");
  guard(
    current.request === next.requestHash &&
      current.previous === before.requestHash &&
      before.requestHash === query.requestHash
  );
  const candidate = candidateId(before.claim);
  guard(next.claim.run !== before.claim.run && candidateId(next.claim) !== candidate);
  const prior = verifiedCleanup(policy, history.collect, history.cleanup);
  guard(
    prior.run === before.claim.run &&
      prior.candidate === candidate &&
      verifyLabOperation(policy, history.collect).requestHash === before.requestHash
  );
  const result = verifyLabReceipt(policy, "writer", history.outcome, query);
  guard(
    result.result === "done" &&
      result.evidence === resultHash(policy.generation, reservationFor(query), sequence - 1, "passed")
  );
  return { candidate, before, next, sequence };
}

export function writerRecovery(
  base: string,
  observe: Observe,
  manager: Pick<ManagedWriter, "restoreSelection">,
  host: Pick<WriterHost, "measure">
): Peer {
  function read() {
    const state = observe();
    const { last, previous, count } = writerJournal(base, state.policy).inventory();
    guard(last && previous?.cleared && !last.start && !last.collect);
    return {
      ...state,
      sequence: count,
      request: last.request,
      previous: previous.request,
      started: false,
      last,
      prior: previous
    };
  }
  function check(h: History) {
    const state = read();
    const { candidate, before, next } = validate(state, h);
    guard(
      state.last.run === next.claim.run &&
        state.last.stage === next.commandHash &&
        state.last.candidate === candidateId(next.claim)
    );
    guard(
      state.prior.run === before.claim.run &&
        state.prior.stage === before.commandHash &&
        state.prior.candidate === candidate &&
        state.prior.collect === verifyLabOperation(state.policy, h.collect).commandHash
    );
    guard(verifyWriterRelease(state.policy, h.stage, host.measure(candidate)) === candidate);
    return { state, candidate };
  }
  return {
    read,
    select(h) {
      const { candidate } = check(h);
      guard(manager.restoreSelection(h.stage) === candidate);
    },
    selected(h) {
      const { state, candidate } = check(h);
      if (!state.last.rollback) return null;
      guard(writerJournal(base, state.policy).selected()?.request === state.previous);
      guard(manager.restoreSelection(h.stage) === candidate);
      return candidate;
    }
  };
}
export function desktopRecovery(base: string, observe: Observe): Peer {
  const storage = openLabStore(base, "desktop");
  function read() {
    const state = structuredClone(observe());
    const result = storage((db) => {
      const identity = db.prepare("SELECT campaign,generation FROM policy WHERE id=1").get();
      guard(
        identity?.["campaign"] === state.policy.campaign && identity["generation"] === state.policy.generation
      );
      const rows = db
        .prepare("SELECT run,request,stage,start,collect FROM claims ORDER BY rowid DESC LIMIT 49")
        .all();
      const [now, prior] = rows;
      guard(
        now &&
          prior &&
          now["start"] === null &&
          now["collect"] === null &&
          typeof prior["collect"] === "string" &&
          typeof prior["start"] === "string"
      );
      const request = now["request"],
        previous = prior["request"];
      guard(typeof request === "string" && typeof previous === "string");
      return { ...state, sequence: rows.length, request, previous, started: false, now, prior };
    });
    guard(isDeepStrictEqual(state, observe()));
    return result;
  }
  function check(h: History) {
    const local = read();
    const v = validate(local, h);
    guard(local.now["run"] === v.next.claim.run && local.now["stage"] === v.next.commandHash);
    guard(
      local.prior["run"] === v.before.claim.run &&
        local.prior["stage"] === v.before.commandHash &&
        local.prior["collect"] === verifyLabOperation(local.policy, h.collect).commandHash
    );
    guard(readRetained(base, local.policy).equals(h.stage));
    const dir = directory(join(base, "lab-desktop"));
    guard(
      checkedBytes(join(dir, v.before.claim.run + ".collected")).equals(
        Buffer.from(JSON.stringify(h.cleanup.desktop.receipt))
      )
    );
    const path = join(dir, v.next.claim.run + ".restored");
    // 持有本机维护锁。验包、回执或标记读取可能阻塞，提交和交付前比较同一现场及两轮领取记录。
    const recheck = () => {
      guard(isDeepStrictEqual(local, read()));
    };
    return { path, candidate: v.candidate, recheck };
  }
  return {
    read,
    select(h: History) {
      const { path, recheck } = check(h);
      const present = inspect(path);
      if (present) guard(checkedBytes(path).equals(h.stage));
      recheck();
      if (!present) writeFileSync(path, h.stage, { flag: "wx", flush: true, mode: 0o600 });
    },
    selected(h: History) {
      const state = check(h);
      const present = inspect(state.path);
      if (present) guard(checkedBytes(state.path).equals(h.stage));
      state.recheck();
      return present ? state.candidate : null;
    }
  };
}

interface Peer {
  read: LocalReader;
  select(h: History): void;
  selected(h: History): string | null;
}
// 两端的本机维护组件各自持有排他锁。中途断开时只核对已有选择；缺失的另一端必须重新通过全部检查。
export function restorePair(history: History, writer: Peer, desktop: Peer) {
  const h = structuredClone(history);
  const peers = [writer, desktop];
  function inspectPair() {
    const a = validate(writer.read(), h),
      b = validate(desktop.read(), h);
    guard(a.sequence === b.sequence && a.candidate === b.candidate);
    return a.candidate;
  }
  const candidate = inspectPair();
  for (const peer of peers) {
    const prior = peer.selected(h);
    guard(prior === null || prior === candidate);
  }
  for (const peer of peers) {
    guard(inspectPair() === candidate);
    if (peer.selected(h) === null) peer.select(h);
    guard(peer.selected(h) === candidate);
  }
  guard(inspectPair() === candidate && peers.every((p) => p.selected(h) === candidate));
  return candidate;
}
