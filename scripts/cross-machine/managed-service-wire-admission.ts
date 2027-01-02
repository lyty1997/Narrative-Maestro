/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：仅在原服务持锁且无未清轮次时核验下一轮收件，不创建批次、扣账、选版或启用普通任务。
 */

import { isDeepStrictEqual } from "node:util";
import { guard } from "./lab.ts";
import {
  candidateId,
  verifyLabOperation,
  type LabPolicy,
  type VerifiedLabOperation
} from "./lab-admission.ts";
import { ledgerStatus, type LabLedger } from "./lab-ledger.ts";
import type { WriterCheck } from "./lab-reservation.ts";
import { acceptanceCount, soakStep } from "./lab-soak.ts";
import type { writerJournal } from "./managed-writer-journal.ts";
import { intakeId, intakeRecords } from "./managed-service-wire-records.ts";
import { servicePaths } from "./managed-service-unit.ts";

// 此处核对收件资格。完成收件后要另行走原本机预检、开批、预扣和两端选版。
interface Local {
  readonly ledger: Pick<LabLedger, "lookup" | "status">;
  readonly journal: Pick<ReturnType<typeof writerJournal>, "inventory">;
  snapshot(raw: Uint8Array, nonce: string): WriterCheck;
  // 复用已核准的程序、实例、停用位、空登记和归档原件。返回当前实物的独立检查点。
  inspect(raw: Buffer, op: VerifiedLabOperation): string;
  hold(): void;
}

export function writerAdmission(policy: LabPolicy, local: Local) {
  const store = intakeRecords(servicePaths.base, policy, local.ledger);
  // 预扣之前只有收件方知道原请求。跨轮复用的原件在收完前没有新文件，
  // 由当前唯一的收件进程保存这段时间的归属，重启只从已核实的记录恢复。
  let intake: ReturnType<typeof intakeId> | undefined;
  let held = false;
  function hold() {
    if (!held) {
      held = true;
      local.hold();
    }
  }
  function preserve<T>(action: () => T) {
    guard(!held);
    try {
      return action();
    } catch (error) {
      hold();
      throw error;
    }
  }
  function ready(raw: Buffer) {
    const op = verifyLabOperation(policy, raw);
    const c = op.claim;
    guard(op.action === "stage" && c.scenario === "workbench");
    const candidate = candidateId(c);
    const anchor = local.inspect(raw, op);
    const { count, last } = local.journal.inventory();
    guard(!local.ledger.lookup(c.run));
    if (last) {
      const prior = local.ledger.lookup(last.run);
      guard(
        last.cleared &&
          last.archive === anchor &&
          prior?.sequence === count &&
          prior.outcome === "passed" &&
          prior.generation === policy.generation &&
          prior.run === last.run &&
          prior.request === last.request &&
          prior.candidate === last.candidate
      );
    } else guard(count === 0);
    const status = ledgerStatus.parse(local.ledger.status());
    guard(
      !status.stopped &&
        !status.exhausted &&
        !status.pendingRun &&
        !status.failures &&
        status.generation === policy.generation &&
        count === status.rounds
    );
    // 第 38 至 45 轮仍需控制端明确签发，且不能更换已完成验收的候选。
    const next = soakStep(count, true);
    const opening = count === 0 || soakStep(count - 1, true).batch !== next.batch;
    guard(
      c.build === next.build && c.round === next.round && status.batches === next.batch - Number(opening)
    );
    if (opening) guard(!status.activeBatch);
    else guard(status.activeBatch === c.batch && status.remainingMs > 0 && last?.candidate === candidate);
    if (count >= acceptanceCount) guard(last?.candidate === candidate);
    return {
      request: op.requestHash,
      command: op.commandHash,
      candidate,
      checkpoint: status.checkpoint,
      sequence: count + 1,
      anchor
    };
  }
  return {
    snapshot(raw: Uint8Array, nonce: string) {
      guard(!held);
      return local.snapshot(raw, nonce);
    },
    recover() {
      preserve(() => {
        intake = store.recover();
      });
    },
    require(op: VerifiedLabOperation) {
      if (op.action === "stop") {
        // 已预扣后由账本持锁核对。不能把明确的非本轮命令当成本机存储故障，
        // 否则拒绝一次旧停机反而会触发整机停用。停止不能等待原件传完。
        if (intake && intake.request !== op.requestHash) {
          const status = preserve(() => local.ledger.status());
          guard(intake.sequence <= status.rounds);
        }
        return;
      }
      preserve(() => {
        const { records, status } = store.scan();
        const prior = local.ledger.lookup(op.claim.run);
        const id = intakeId(op, prior?.sequence ?? status.rounds + 1);
        guard(isDeepStrictEqual(records[id.sequence - 1], id));
      });
    },
    admit(input: Uint8Array, active: () => void) {
      const raw = Buffer.from(input);
      const op = verifyLabOperation(policy, raw);
      guard(op.action === "stage");
      const { records, candidates, status } = preserve(() => store.scan());
      const prior = records.find((r) => r.run === op.claim.run);
      if (prior)
        preserve(() => {
          guard(isDeepStrictEqual(prior, intakeId(op, prior.sequence)));
        });
      if (records.length > status.rounds)
        preserve(() => {
          guard(isDeepStrictEqual(records.at(-1), intakeId(op, status.rounds + 1)));
        });
      const original = ready(raw);
      const id = intakeId(op, original.sequence);
      const cached = candidates.includes(id.candidate);
      guard(original.checkpoint === status.checkpoint && (cached || candidates.length < 3));
      active();
      // 首次封存须先持久化意图。跨轮复用并不写入原件，须先收全本次流，
      // 否则新的轮序记录和旧原件就可能在断流重启后伪装成收件成功。
      const reuse = !prior && cached;
      if (!prior && !reuse)
        preserve(() => {
          store.append(id);
        });
      intake = id;
      return {
        cached,
        command: original.command,
        check() {
          if (!reuse)
            preserve(() => {
              store.exact(id);
            });
          guard(isDeepStrictEqual(ready(raw), original));
        },
        complete(approved: () => void) {
          approved();
          if (reuse) {
            guard(isDeepStrictEqual(ready(raw), original));
            approved();
          }
          preserve(() => {
            if (reuse) store.append(id);
            store.exact(id);
            store.scan();
          });
        }
      };
    },
    hold
  };
}
export type WriterAdmission = ReturnType<typeof writerAdmission>;
