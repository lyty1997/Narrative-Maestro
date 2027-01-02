/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：将固定准备端的建库、禁用核对、封存和清卷严格分开，停机或证据缺失时保留现场。
 */
import { isDeepStrictEqual as same } from "node:util";
import { digest } from "../native/package.ts";
import { guard } from "./lab.ts";
import { privateFrames, type PrivatePipes } from "./managed-service-pipe-io.ts";
import {
  audit,
  cleared,
  frame,
  owned,
  retainedRows,
  seal,
  verifyJob,
  verifySealed,
  type History,
  type Launch,
  type Rows
} from "./managed-service-pipe-records.ts";

// 仅在准备账号内装配。inventory 必须逐个检查本轮容器、网络、卷的标签，不能用数量替代归属。
// 引擎、数据库和工作台的运行配置始终留在本机，准备端只返回原任务和已核对的结果。
export interface PreparationBackend {
  history(): History | undefined;
  provision(input: Launch, signal: AbortSignal): Promise<unknown>;
  inventory(run: string, signal: AbortSignal): Promise<unknown>;
  disabled(run: string, signal: AbortSignal): Promise<unknown>;
  save(run: string, prior: History | undefined, rows: Rows, reference: string): void;
  audit(run: string, signal: AbortSignal): Promise<unknown>;
  release(run: string, signal: AbortSignal): Promise<void>;
}

export async function servePreparation(io: PrivatePipes, stop: AbortSignal, source: PreparationBackend) {
  const wire = privateFrames(io, stop, true);
  const { signal } = wire;
  try {
    const first = frame.parse(await wire.read());
    guard(first.n === 1 && first.command.phase === "prepare");
    const { run, request, start, launch, previous } = first.command;
    const prior = structuredClone(source.history());
    guard(launch.run === run && prior?.run !== run && (prior?.sha256 ?? null) === previous);
    signal.throwIfAborted();
    const task = await source.provision(launch, signal);
    signal.throwIfAborted();
    const resources = await source.inventory(run, signal);
    const job = verifyJob(launch, { job: task, resources });
    const jobHash = digest(JSON.stringify(job));
    guard(same(source.history(), prior));
    await wire.send({ ...first, value: { job, resources } });

    let n = 1;
    let retire: string | undefined;
    let rows: Rows | undefined;
    let sealed = false;
    let reread = false;
    let confirmed: { collect: string; audit: ReturnType<typeof audit.parse> } | undefined;
    function preserved() {
      signal.throwIfAborted();
      if (sealed && rows) verifySealed(source.history(), run, rows);
      else guard(same(source.history(), prior));
    }
    async function inspect() {
      preserved();
      guard(owned.parse(await source.inventory(run, signal)).run === run);
      preserved();
      const current = retainedRows(prior, await source.disabled(run, signal));
      preserved();
      guard(!rows || same(rows, current));
      return current;
    }
    for (;;) {
      const next = frame.parse(await wire.read());
      const cmd = next.command;
      guard(
        cmd.phase !== "prepare" &&
          next.n === ++n &&
          cmd.run === run &&
          cmd.request === request &&
          cmd.start === start &&
          cmd.job === jobHash
      );
      retire ??= cmd.retire;
      guard(retire === cmd.retire);
      guard(!confirmed || cmd.phase === "release");
      if (cmd.phase === "disabled") {
        rows = await inspect();
        if (cmd.collect) {
          // 先完成耗时的查库和费用复核，只回证据。此处还没有任何清卷许可。
          guard(sealed && reread);
          const actual = audit.parse(await source.audit(run, signal));
          guard(actual.run === run);
          preserved();
          confirmed = { collect: cmd.collect, audit: actual };
          await wire.send({ ...next, value: { ...confirmed, stamp: seal(run, rows) } });
          continue;
        }
        if (sealed) reread = true;
        await wire.send({ ...next, value: rows });
        continue;
      }
      guard(rows && same(cmd.stamp, seal(run, rows)));
      if (cmd.phase === "archive") {
        guard(!sealed);
        await inspect();
        preserved();
        source.save(run, structuredClone(prior), structuredClone(rows), cmd.stamp.reference);
        sealed = true;
        preserved();
        await wire.send({ ...next, value: verifySealed(source.history(), run, rows) });
        continue;
      }
      // 中断和异常不能触发清理。只有第四步能到达这里，且须在归档后重新查询过本库。
      guard(confirmed?.collect === cmd.collect && same(confirmed.audit, cmd.audit));
      preserved();
      await source.release(run, signal);
      preserved();
      const evidence = cleared.parse(await source.inventory(run, signal));
      guard(evidence.run === run);
      preserved();
      await wire.send({ ...next, value: evidence }, true);
      await wire.end();
      return;
    }
  } catch {
    wire.cancel();
    throw Error("准备端未确认完成");
  }
}
