/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：组合既有准备管道和单个普通执行器。分别核清准备进程、业务进程和两端停机，异常只停本轮。
 */

import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { isDeepStrictEqual as same } from "node:util";
import { z } from "zod";
import { digest } from "../native/package.ts";
import { start, type Job } from "./batch-policy.ts";
import { guard } from "./lab.ts";
import { preparationSteps, type LocalPreparation } from "./managed-service-pipe.ts";
import { launch, type Launch } from "./managed-service-pipe-records.ts";
import type { LocalTasks } from "./managed-service-round.ts";
import { monitorBatch } from "./managed-service-runner-io.ts";
import type { WriterSelection } from "./managed-writer-journal.ts";

// 仅给本机固定程序装配。普通进程必须由核准的启动组件创建，传入的始终是本轮已核实的工作。
// 业务输入不经过请求入口，停止和审计分别读取独立的本机检查结果，不能由业务日志代填。
interface FixedTasks extends LocalPreparation {
  idle(): boolean;
  // 只执行同步创建。返回后由 monitorBatch 统一取消和等待，避免 spawn 与外层各发一次信号。
  start(input: Readonly<Launch>): ChildProcessWithoutNullStreams;
  stopped(run: string): unknown;
  hold(): void;
}
const stopped = z.strictObject({
  a: z.literal(true),
  b: z.literal(true),
  drivers: z.literal(0),
  unresolved: z.literal(0)
});
interface Active {
  readonly input: Readonly<Launch>;
  readonly selected: WriterSelection;
  readonly stop: AbortController;
  job?: Job;
  worker?: ReturnType<typeof monitorBatch>;
  releasing: boolean;
}
export function managedTasks(fixed: FixedTasks): LocalTasks {
  let current: Active | undefined;
  let closed = false;
  let failed = false;

  function round(run?: string) {
    guard(!closed && current && (!run || current.input.run === run));
    current.stop.signal.throwIfAborted();
    return current;
  }
  function contain() {
    if (closed) return;
    closed = true;
    current?.stop.abort();
    prep.contain();
  }
  function fail(item: Active) {
    if (closed || current !== item) return;
    contain();
    try {
      fixed.hold();
    } catch {
      failed = true;
    }
  }
  const prep = preparationSteps({
    selected: () => fixed.selected(),
    history: () => fixed.history(),
    audit(run) {
      const item = round(run);
      guard(item.worker);
      item.worker.confirmed();
      return fixed.audit(run);
    },
    open(signal) {
      const item = round();
      const port = fixed.open(signal);
      // 在 prepare 返回与下一次管道读写之间也要观察进程退出，不能拿旧 job 启动。
      const stopped = () => {
        if (!item.releasing) fail(item);
      };
      signal.addEventListener("abort", stopped, { once: true });
      void port.closed.then(
        (code) => {
          if (!item.releasing || code !== 0) fail(item);
        },
        () => {
          fail(item);
        }
      );
      if (signal.aborted) stopped();
      return port;
    }
  });
  return {
    idle: () => !closed && !current && prep.idle() && fixed.idle(),
    async prepare(input, fence) {
      guard(!current && !closed && prep.idle() && fixed.idle());
      fence.signal.throwIfAborted();
      fence.check();
      const selected = structuredClone(fixed.selected());
      guard(selected);
      const item: Active = {
        input: Object.freeze(launch.parse(input)),
        selected,
        stop: new AbortController(),
        releasing: false
      };
      current = item;
      try {
        const value = await prep.prepare(item.input, fence);
        round(input.run);
        guard(same(fixed.selected(), selected));
        item.job = start.parse(value);
        return structuredClone(item.job);
      } catch {
        fail(item);
        throw Error("准备进程未确认");
      }
    },
    async launch(input, fence, ready) {
      const item = round(input.run);
      guard(same(item.input, input) && item.job && !item.worker && !item.releasing);
      try {
        const lifetime = AbortSignal.any([fence.signal, item.stop.signal]);
        // 准备完成后只能新增已核实的任务摘要。以同一份选择记录核对实际启动、登记前后。
        const expected = { ...item.selected, job: digest(JSON.stringify(item.job)) };
        function check() {
          lifetime.throwIfAborted();
          guard(same(fixed.selected(), expected));
          fence.check();
          lifetime.throwIfAborted();
        }
        check();
        const child = fixed.start(item.input);
        item.worker = monitorBatch(child, item.input, item.job, lifetime, () => {
          fail(item);
        });
        await item.worker.ready({ check, signal: lifetime }, ready);
        round(input.run);
      } catch {
        fail(item);
        throw Error("原站进程启动未确认");
      }
    },
    async awaitCompletion(fence) {
      const item = round();
      guard(item.job && item.worker && !item.releasing);
      await item.worker.awaitCompletion(fence);
      guard(round() === item);
    },
    stopped() {
      const item = round();
      guard(item.job && item.worker);
      const state = stopped.parse(fixed.stopped(item.input.run));
      return { ...state, job: structuredClone(item.job), completion: item.worker.completion() };
    },
    disabledRows: () => prep.disabledRows(),
    archive: (rows, expected) => prep.archive(rows, expected),
    async removed(expected, fence) {
      const item = round();
      guard(item.worker && !item.releasing);
      await item.worker.removed(expected, fence);
    },
    audit: (run) => prep.audit(run),
    async release(run, fence) {
      const item = round(run);
      guard(item.worker && !item.releasing);
      try {
        item.worker.confirmed();
        item.releasing = true;
        await prep.release(run, fence);
        item.worker.confirmed();
        round(run);
        guard(prep.idle() && fixed.idle());
        current = undefined;
      } catch {
        fail(item);
        throw Error("本轮资源回收未确认");
      }
    },
    contain,
    async drain() {
      contain();
      const settled = await Promise.allSettled([prep.drain(), current?.worker?.drain()]);
      guard(!failed && !current && settled.every((item) => item.status === "fulfilled"));
    }
  };
}
