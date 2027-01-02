/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：用已落盘的写作机选择器驱动本机私有管道，未知结果不重发，不向控制端转发本机材料。
 */
import { isDeepStrictEqual as same } from "node:util";
import { digest } from "../native/package.ts";
import { guard } from "./lab.ts";
import { normalMs, startMs, labClock } from "./lab-window.ts";
import { privateFrames, whileActive, type PrivatePipes } from "./managed-service-pipe-io.ts";
import {
  audit,
  cleared,
  frame,
  launch,
  reply,
  retainedRows,
  seal,
  verifyJob,
  verifySealed,
  type Command,
  type History,
  type Rows
} from "./managed-service-pipe-records.ts";
import type { LocalTasks } from "./managed-service-round.ts";
import type { WriterSelection } from "./managed-writer-journal.ts";

export interface LocalPreparation {
  selected(): WriterSelection | undefined;
  history(): History | undefined;
  audit: LocalTasks["audit"];
  // 固定启动器持有进程和退出状态。取消须收回准备进程，但不得把异常退出当作清卷指令。
  open(signal: AbortSignal): PrivatePipes & { readonly closed: Promise<number | null> };
}

type Steps = Pick<
  LocalTasks,
  "prepare" | "disabledRows" | "archive" | "audit" | "release" | "idle" | "contain" | "drain"
>;

function round(local: LocalPreparation, initial: WriterSelection, stop: AbortController) {
  const { run, request, start } = initial;
  guard(start);
  const common = { run, request, start };
  const prior = structuredClone(local.history());
  guard(prior?.run !== run);
  const port = local.open(stop.signal);
  const closed = port.closed.catch(() => null);
  const wire = privateFrames(port, stop.signal, false);
  let job: string | undefined;
  let retire: string | undefined;
  let rows: Rows | undefined;
  let archived = false;
  let idle = false;
  let busy = false;
  let n = 0;
  let terminating = false;
  void closed.then((code) => {
    if (!terminating || code !== 0) stop.abort();
  });
  wire.signal.addEventListener(
    "abort",
    () => {
      stop.abort();
    },
    { once: true }
  );

  function inspect() {
    stop.signal.throwIfAborted();
    const row = local.selected();
    guard(
      row?.run === run &&
        row.request === request &&
        row.start === start &&
        row.candidate === initial.candidate &&
        row.stage === initial.stage &&
        row.baseline === initial.baseline &&
        row.staged &&
        !row.rollback &&
        !row.cleared
    );
    if (!archived) guard(!row.archive && !row.collect && same(local.history(), prior));
    else {
      guard(rows);
      verifySealed(local.history(), run, rows);
    }
    if (!job) guard(!row.job && !row.running && !row.retire);
    else {
      guard(row.job === job && row.running && row.retire);
      retire ??= row.retire;
      guard(row.retire === retire);
    }
    return row;
  }

  async function exchange(command: Command, verify?: () => void) {
    const current = structuredClone(inspect());
    const question = frame.parse({ n: ++n, command });
    const final = command.phase === "release";
    verify?.();
    stop.signal.throwIfAborted();
    if (final) terminating = true;
    const [response] = await Promise.all([wire.read(final), wire.send(question)]);
    const result = reply.parse(response);
    guard(result.n === n && same(result.command, question.command));
    if (command.phase === "archive") {
      guard(same(result.value, command.stamp));
      archived = true;
    }
    guard(same(inspect(), current));
    return result.value;
  }

  async function step<T>(work: () => Promise<T>, signal?: AbortSignal, ms = normalMs) {
    const deadline = labClock().window(ms);
    const abort = () => {
      stop.abort();
    };
    const timer = setTimeout(abort, ms);
    signal?.addEventListener("abort", abort, { once: true });
    try {
      guard(!busy && !idle);
      busy = true;
      signal?.throwIfAborted();
      const result = await work();
      stop.signal.throwIfAborted();
      deadline.remaining();
      return result;
    } catch {
      stop.abort();
      throw Error("准备阶段未获确认");
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", abort);
      busy = false;
    }
  }

  return {
    closed,
    idle: () => idle,
    prepare(input, fence) {
      return step(
        async () => {
          guard(!job && n === 0 && prior?.run !== run);
          const value = launch.parse(input);
          guard(value.run === run && value.candidate === initial.candidate);
          const result = await exchange(
            {
              ...common,
              phase: "prepare",
              launch: value,
              previous: prior?.sha256 ?? null
            },
            () => {
              fence.check();
            }
          );
          const verified = verifyJob(value, result);
          fence.check();
          job = digest(JSON.stringify(verified));
          return verified;
        },
        fence.signal,
        startMs
      );
    },
    disabledRows() {
      return step(async () => {
        inspect();
        guard(job && retire);
        const value = await exchange({ ...common, phase: "disabled", job, retire });
        const records = retainedRows(prior, value);
        guard(!rows || same(records, rows));
        rows = records;
        return structuredClone(rows);
      });
    },
    archive(records, expected) {
      return step(async () => {
        guard(job && retire && !archived && rows && same(rows, records));
        const stamp = seal(run, rows);
        guard(stamp.reference === expected);
        await exchange({ ...common, phase: "archive", job, retire, stamp });
      });
    },
    audit(id) {
      guard(id === run && archived && inspect().collect);
      return local.audit(run);
    },
    release(id, fence) {
      return step(async () => {
        const { collect, archive } = inspect();
        guard(run === id && collect && archive && job && retire && archived && rows);
        const evidence = audit.parse(local.audit(run));
        guard(evidence.run === run);
        fence.check();
        // 准备端与本机核对同一原案。等库、等锁和传输回来后重验，再下达唯一一次清卷。
        const stamp = seal(run, rows);
        const approval = await exchange({ ...common, phase: "disabled", job, retire, collect });
        guard(same(approval, { collect, audit: evidence, stamp }));
        const result = await exchange(
          {
            ...common,
            phase: "release",
            job,
            retire,
            stamp,
            collect,
            audit: evidence
          },
          () => {
            guard(same(evidence, audit.parse(local.audit(run))));
            guard(inspect().collect === collect);
            fence.check();
          }
        );
        guard(cleared.parse(result).run === run);
        await wire.end();
        guard((await whileActive(stop.signal, closed)) === 0);
        guard(inspect().collect === collect);
        fence.check();
        idle = true;
      }, fence.signal);
    }
  } satisfies Omit<Steps, "contain" | "drain"> & { closed: Promise<number | null> };
}

export function preparationSteps(local: LocalPreparation): Steps {
  let current: ReturnType<typeof round> | undefined;
  let stop: AbortController | undefined;
  let contained = false;
  function active() {
    guard(!contained && current && !current.idle());
    return current;
  }
  return {
    idle: () => !contained && (!stop || current?.idle() === true),
    async prepare(input, fence) {
      guard(!contained && (!stop || current?.idle()));
      fence.signal.throwIfAborted();
      fence.check();
      const row = structuredClone(local.selected());
      guard(
        row?.run === input.run &&
          row.candidate === input.candidate &&
          row.start &&
          row.staged &&
          !row.rollback &&
          !row.job &&
          !row.running &&
          !row.cleared
      );
      stop = new AbortController();
      try {
        current = round(local, row, stop);
        return await current.prepare(input, fence);
      } catch {
        contained = true;
        stop.abort();
        throw Error("准备启动未确认");
      }
    },
    disabledRows: () => active().disabledRows(),
    archive: (rows, expected) => active().archive(rows, expected),
    audit: (run) => active().audit(run),
    release: (run, fence) => active().release(run, fence),
    contain() {
      contained = true;
      stop?.abort();
    },
    async drain() {
      stop?.abort();
      if (current) guard((await current.closed) === 0);
    }
  };
}
