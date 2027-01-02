/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：串联本机准备、两次登记、逐台退役与归档回读，保留独立的删卷关口。
 */
import { isDeepStrictEqual } from "node:util";
import { guard } from "./lab.ts";
import { wireBudget } from "./managed-service-wire-io.ts";
import { openWriterRegistrar } from "./managed-service-pairing.ts";
import { serviceHistory, type LocalCheck } from "./managed-service-registry.ts";
import type { SiteDrivers } from "./managed-site.ts";
import { referenceHash, verifyRetention } from "./removal-history.ts";

type Launch = Parameters<SiteDrivers["launch"]>[0];
type Registrar = Awaited<ReturnType<typeof openWriterRegistrar>>;

// 这是固定程序内部的本机分工，操作单不能提供实现、进程参数或路径。
// 普通执行器在首个原站 API 就绪时等登记，在 requireStopped 后等 REMOVED。
// 准备端保存归档和最终释放是两次独立操作，后者只从 ManagedWriter.collect 到达。
export interface LocalTasks extends Pick<
  SiteDrivers,
  "idle" | "prepare" | "stopped" | "disabledRows" | "archive" | "audit" | "release" | "contain" | "drain"
> {
  launch(input: Launch, fence: LocalCheck, ready: () => Promise<void>): Promise<void>;
  awaitCompletion(fence: LocalCheck): Promise<void>;
  removed(expected: string, fence: LocalCheck): Promise<void>;
}

export interface LocalChecks {
  readonly signal: AbortSignal;
  readonly pins: Parameters<typeof openWriterRegistrar>[0];
  check(run: string): void;
  idle(): ReturnType<SiteDrivers["activity"]>;
  halted(): boolean;
  hold(): void;
}

interface Round {
  readonly input: Launch;
  starting?: Promise<Registrar>;
  registrar?: Registrar;
  freezing?: boolean;
  retiring?: LocalCheck;
  archived?: string;
}

export function writerDrivers(tasks: LocalTasks, local: LocalChecks): SiteDrivers {
  let current: Round | undefined;
  let closed = false;
  function checked() {
    local.signal.throwIfAborted();
    guard(!closed && current);
    local.check(current.input.run);
    return current;
  }
  function retirement() {
    const round = checked();
    guard(round.registrar && round.retiring);
    round.retiring.check();
    return { round, registrar: round.registrar, fence: round.retiring };
  }

  return {
    idle: () => !closed && !current && tasks.idle(),
    halted: () => closed || local.signal.aborted || local.halted(),
    pendingRegistration: () => current?.registrar?.pendingRegistration(),
    activity() {
      if (!current) return local.idle();
      return retirement().registrar.activity();
    },
    async prepare(input, fence) {
      guard(!closed && !current && tasks.idle());
      fence.check();
      current = { input };
      checked();
      const job = await tasks.prepare(input, {
        check: fence.check,
        signal: AbortSignal.any([fence.signal, local.signal])
      });
      checked();
      return job;
    },
    async launch(input, fence) {
      const round = checked();
      guard(round.input === input && !round.starting);
      const launch = { check: fence.check, signal: AbortSignal.any([fence.signal, local.signal]) };
      await tasks.launch(input, launch, async () => {
        guard(checked() === round && !round.starting);
        fence.check();
        // 登记已落盘但公钥尚未发布时，完整安装校验必然不匹配。
        // 只复核本机停用标记和持久账本中的原轮次，不能凭未取消的信号放行。
        const checkPending = () => {
          launch.signal.throwIfAborted();
          guard(!round.freezing && !local.halted() && checked() === round);
          launch.signal.throwIfAborted();
        };
        round.starting = openWriterRegistrar(
          local.pins,
          input.run,
          { ...launch, checkPending, confirmRegistration: fence.confirmRegistration },
          () => {
            local.hold();
          }
        );
        round.registrar = await round.starting;
        guard(checked() === round);
      });
      guard(checked() === round && round.registrar);
      fence.check();
    },
    async freeze(run, signal, wait) {
      const budget = wait ?? wireBudget(signal).normal;
      const round = checked();
      guard(round.input.run === run && !round.freezing && round.registrar);
      round.freezing = true;
      const check = () => {
        signal.throwIfAborted();
        guard(checked() === round && !local.halted());
        signal.throwIfAborted();
      };
      // 原启动许可在 retire 意图落盘时已经关闭，后续只使用该轮退役许可。
      const fence = { signal: AbortSignal.any([signal, local.signal]), check };
      // 桌面退出时，原站可能还在查回两台设备。只等本进程原号的完整帧，不在登记锁内等待。
      const waiting = {
        signal: AbortSignal.any([fence.signal, budget.signal]),
        check() {
          check();
          budget.check();
        }
      };
      waiting.check();
      await round.registrar.freeze(waiting);
      waiting.check();
      await tasks.awaitCompletion(waiting);
      waiting.check();
      round.retiring = fence;
    },
    stopped() {
      retirement();
      return tasks.stopped();
    },
    async remove(id, signal) {
      const { round, registrar, fence } = retirement();
      guard(!round.archived);
      await registrar.remove(id, { check: fence.check, signal: AbortSignal.any([fence.signal, signal]) });
      fence.check();
    },
    async disabledRows() {
      const { fence } = retirement();
      const rows = await tasks.disabledRows();
      fence.check();
      return rows;
    },
    async archive(rows, expected) {
      const { round, fence } = retirement();
      guard(!round.archived && referenceHash(rows) === expected);
      await tasks.archive(structuredClone(rows), expected);
      fence.check();
      const stored = serviceHistory();
      guard(stored?.run === round.input.run && isDeepStrictEqual(stored.rows, rows));
      const actual = verifyRetention(stored, await tasks.disabledRows(), expected);
      guard(isDeepStrictEqual(actual, rows));
      fence.check();
      // 固定执行器须查回同一禁用集合并正常退出。回执丢失时不重复驱动。
      await tasks.removed(expected, fence);
      fence.check();
      guard(isDeepStrictEqual(serviceHistory(), stored));
      round.archived = stored.sha256;
    },
    audit(run) {
      const { round } = retirement();
      guard(round.input.run === run && round.archived && serviceHistory()?.sha256 === round.archived);
      return tasks.audit(run);
    },
    async release(run, fence) {
      const { round, registrar } = retirement();
      guard(round.input.run === run && round.archived && serviceHistory()?.sha256 === round.archived);
      fence.check();
      await tasks.release(run, { check: fence.check, signal: AbortSignal.any([fence.signal, local.signal]) });
      // 清卷前由准备端复核原停机证明。成功返回时任务对象已释放，不能再让
      // collect 的前置检查读取它。改核仍存活的本轮退役许可、归档和空闲状态。
      function released() {
        fence.signal.throwIfAborted();
        guard(retirement().round === round && !local.halted());
        guard(tasks.idle() && serviceHistory()?.sha256 === round.archived);
        fence.signal.throwIfAborted();
      }
      released();
      await registrar.drain();
      released();
      current = undefined;
    },
    contain() {
      if (closed) return;
      closed = true;
      tasks.contain();
    },
    async drain() {
      // withManagedSite 已取消信号并等待在途动作，收完两个持有方才交回单实例锁。
      const closedRegistrar = async () => {
        const port = await current?.starting;
        await port?.drain();
      };
      const status = await Promise.allSettled([closedRegistrar(), tasks.drain()]);
      guard(status.every((result) => result.status === "fulfilled"));
    }
  };
}
