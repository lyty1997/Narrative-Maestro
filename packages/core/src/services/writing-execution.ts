/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：在受管租约内按委托身份核对材料、登记外呼、计量和交回候选。
 */

import type { WithTenantTransaction, TenantDb } from "../db/transaction.ts";
import type { WritingAttemptGuard } from "../domain/writing-attempt.ts";
import type { WritingJob, WritingTask } from "../repositories/writing-attempts.ts";
import type { ChapterStreamLeaseService } from "./chapter-stream-lease.ts";
import type { ContentSafetyService } from "./content-safety-service.ts";
import {
  recheckWritingBasis,
  loadWritingMaterials,
  writingUse,
  type WritingSources
} from "./writing-basis.ts";
import { writingInput, WritingError, completeWritingText, type WritingGateway } from "./writing-context.ts";
import { claimWriting } from "./writing-lease.ts";
import { completeWriting, recordFailure } from "./writing-lifecycle.ts";
import { STATIC_TOOL_REGISTRY } from "./tool-registry.ts";

export interface WritingExecutionDeps {
  readonly withTenantTransaction: WithTenantTransaction;
  readonly sources: WritingSources;
  readonly gateway: WritingGateway;
  readonly contentSafetyService: ContentSafetyService;
  readonly leases: ChapterStreamLeaseService;
}

interface Execution {
  readonly task: WritingTask;
  readonly number: 1 | 2;
  readonly signal: AbortSignal;
  readonly assertLease: () => Promise<void>;
}

function attemptGuard(deps: WritingExecutionDeps, e: Execution): WritingAttemptGuard {
  const { task, number, assertLease } = e;
  const { withTenantTransaction: run, sources } = deps;
  return {
    number,
    async reserve(r) {
      if (
        r.writerTaskId !== task.writerTaskId ||
        r.tenantId !== task.tenantId ||
        r.userId !== task.userId ||
        r.projectId !== task.projectId ||
        r.chapterId !== task.chapterId ||
        r.traceId !== task.traceId ||
        r.attemptNo !== number
      )
        throw new WritingError("llm.provider_protocol_error");
      await run(
        task,
        async (tx) => {
          if (!(await recheckWritingBasis(tx, task, task.projectId, task.question, task.basis, sources)))
            throw new WritingError("director.turn_superseded");
          await assertLease();
          await tx.writingAttempts.register(task, r);
        },
        { statementTimeoutMs: 2000 }
      );
      // 登记需先提交。连接在提交过程中失效时保留待核的原尝试，绝不补发。
      await assertLease();
    },
    async observe(callId) {
      await run(
        task,
        async (tx) => {
          await assertLease();
          if (!(await tx.writingAttempts.observe(task, callId))) throw new WritingError("writer.lease_lost");
          await assertLease();
        },
        { statementTimeoutMs: 2000 }
      );
    },
    async settle(tx, usage, reason) {
      await assertLease();
      if (!(await tx.writingAttempts.settle(task, usage.callId, usage.id, reason)))
        throw new WritingError("writer.lease_lost");
      await assertLease();
    }
  };
}

async function execute(deps: WritingExecutionDeps, e: Execution): Promise<void> {
  const { task, signal, assertLease } = e;
  const { withTenantTransaction: run, sources, gateway } = deps;
  const current = await run(task, (tx) =>
    recheckWritingBasis(tx, task, task.projectId, task.question, task.basis, sources)
  );
  if (!current) throw new WritingError("director.turn_superseded");
  await assertLease();
  const materials = await loadWritingMaterials(task, sources, current, signal);
  signal.throwIfAborted();
  STATIC_TOOL_REGISTRY.getToolbox({
    agent: "writer",
    task_kind: "writer_proposal",
    project_id: task.projectId,
    task_id: task.writerTaskId
  });
  const request = writingInput(task, materials, gateway);
  const output = await gateway.write({ ...request, task, guard: attemptGuard(deps, e), signal });
  await assertLease();
  if (!completeWritingText(output.text)) throw new WritingError("llm.schema_validation_failed");
  if (!(await deps.contentSafetyService.check(output.text, "commit", { executionSignal: signal })).ok)
    throw new WritingError("content_safety.generated_blocked");
  await run(
    task,
    async (tx) => {
      const mode = await writingUse(tx, task, task.projectId, task.question, task.basis, sources);
      await completeWriting(tx, task, output, mode, assertLease);
    },
    { statementTimeoutMs: 2000 }
  );
}

async function fail(tx: TenantDb, task: WritingTask, code: string, assertLease: () => Promise<void>) {
  const locked = await tx.writingAttempts.find(task, true);
  if (locked?.generation !== task.generation || locked.status !== "running" || !locked.live) return;
  const attempt = await tx.writingAttempts.latest(task.writerTaskId);
  await assertLease();
  await recordFailure(tx, task, attempt, code);
  await assertLease();
}

export async function executeWriting(
  deps: WritingExecutionDeps,
  job: WritingJob,
  shutdown?: AbortSignal
): Promise<void> {
  const { leases, withTenantTransaction: run } = deps;
  if (shutdown?.aborted) return;
  const acquired = await leases.acquire(job.tenantId, job.writerTaskId);
  if (!acquired.acquired) return;
  const lease = acquired.lease;
  try {
    if (shutdown?.aborted) return;
    const claimed = await claimWriting(run, job, shutdown);
    if (!claimed) return;
    const { task } = claimed;
    const controller = new AbortController();
    const signal = shutdown ? AbortSignal.any([shutdown, controller.signal]) : controller.signal;
    const renew = leases.startRenewal(lease, () =>
      run(job, (tx) => tx.writingAttempts.renew(task), { statementTimeoutMs: 2000 })
    );
    const watch = renew.outcome.then((outcome) => {
      if (outcome.kind !== "stopped") controller.abort(new WritingError("writer.lease_lost"));
    });
    const assertLease = async (): Promise<void> => {
      if (!(await leases.isOwner(lease)) || signal.aborted) throw new WritingError("writer.lease_lost");
    };
    try {
      await execute(deps, { ...claimed, assertLease, signal });
    } catch (error) {
      // 丢失租约的原进程不能改写权威状态。扫描方会按原任务的持久尝试决定是否待核。
      if (!signal.aborted && (await leases.isOwner(lease))) {
        await run(
          job,
          (tx) => fail(tx, task, error instanceof WritingError ? error.code : "system.unknown", assertLease),
          { statementTimeoutMs: 2000 }
        );
      }
      if (!signal.aborted && !(error instanceof WritingError)) throw error;
    } finally {
      await renew.stop();
      await watch;
    }
  } finally {
    await leases.release(lease);
  }
}
