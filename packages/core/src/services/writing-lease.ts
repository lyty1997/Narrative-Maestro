/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：认领原任务或核对失去执行权的原尝试。未确认的外呼只保留等待核实。
 */

import { z } from "zod";
import { UuidSchema } from "@narrative-maestro/shared";
import type { WithTenantTransaction } from "../db/transaction.ts";
import type { WritingJob, WritingTask, WritingAttempt } from "../repositories/writing-attempts.ts";
import { failWriting, recordFailure, startWriting } from "./writing-lifecycle.ts";

// 只能由能证明指定请求永久未受理的受信适配器实现。查不到、无输出、连接中断均应返回 null。
export type NonexecutionProbe = (
  identity: Readonly<Pick<WritingAttempt, "writerTaskId" | "callId" | "provider">>
) => Promise<unknown>;
const nonexecution = z.strictObject({
  callId: UuidSchema,
  writerTaskId: UuidSchema,
  provider: z.string().min(1),
  outcome: z.literal("never_accepted"),
  receiptId: UuidSchema
});

export async function reconcileWriting(
  run: WithTenantTransaction,
  job: WritingJob,
  probe: NonexecutionProbe
): Promise<boolean> {
  const prior = await run(job, async (tx) => {
    const task = await tx.writingAttempts.find(job);
    if (task?.status !== "outcome_unknown") return null;
    return tx.writingAttempts.latest(job.writerTaskId);
  });
  if (!prior || prior.responseSeen || prior.usageId || prior.unexecutedReceipt) return false;
  const { callId, writerTaskId, provider } = prior;
  const proof = nonexecution.safeParse(await probe({ callId, writerTaskId, provider })).data;
  if (proof?.callId !== callId || proof.writerTaskId !== writerTaskId || proof.provider !== provider)
    return false;
  return run(job, async (tx) => {
    const task = await tx.writingAttempts.find(job, true);
    if (task?.status !== "outcome_unknown" || task.generation !== prior.generation) return false;
    const accepted = await tx.writingAttempts.confirmUnexecuted(task, callId, proof.receiptId);
    if (accepted && prior.attemptNo === 2) await failWriting(tx, task, "llm.provider_error");
    return accepted;
  });
}

export async function claimWriting(
  run: WithTenantTransaction,
  job: WritingJob,
  shutdown?: AbortSignal
): Promise<{ task: WritingTask; number: 1 | 2 } | null> {
  return run(
    job,
    async (tx) => {
      const attempts = tx.writingAttempts;
      const task = await attempts.find(job, true);
      if (!task || !(task.status === "queued" || (task.status === "running" && !task.live))) return null;
      const a = await attempts.latest(job.writerTaskId);
      // 等候任务行锁时可能已停机。写入新执行代次前复核，留给下一进程立即接手。
      if (shutdown?.aborted) return null;
      if (a && !a.unexecutedReceipt) {
        // 过期只接手核对。已计量但未交回的正文也不交给后来的执行者。
        if (task.status === "running") await recordFailure(tx, task, a, "writer.lease_lost", true);
        return null;
      }
      if (a && (a.attemptNo !== 1 || !a.mayRetry)) return null;
      if (!(await attempts.claim(task))) return null;
      if (task.generation === 0) await startWriting(tx, task);
      return {
        task: { ...task, status: "running", generation: task.generation + 1, live: true },
        number: a ? 2 : 1
      };
    },
    { statementTimeoutMs: 2000 }
  );
}
