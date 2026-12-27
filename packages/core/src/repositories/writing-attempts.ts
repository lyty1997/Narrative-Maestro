/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：约束写作任务的持久代次、外呼尝试和只读核对依据。
 */

import type { WritingRequest } from "./writing-repository.ts";
import type { WritingStatus } from "../domain/director-writing.ts";
import type { WritingReservation } from "../domain/writing-attempt.ts";
import type { TenantContext } from "../context.ts";

export interface WritingJob extends TenantContext {
  readonly writerTaskId: string;
}
export interface WritingOwner {
  readonly writerTaskId: string;
  readonly generation: number;
}
export interface WritingTask extends WritingRequest, WritingOwner {
  readonly status: WritingStatus;
  readonly live: boolean;
  readonly question: string;
  readonly createdAt: Date;
  readonly resultText: string | null;
  readonly failureCode: string | null;
}
export type WritingTarget =
  { readonly writerTaskId: string } | { readonly id: string; readonly projectId: string };
export interface WritingAttempt extends WritingOwner {
  readonly callId: string;
  readonly provider: string;
  readonly attemptNo: number;
  readonly usageId: string | null;
  readonly finishReason: string | null;
  readonly responseSeen: boolean;
  readonly unexecutedReceipt: string | null;
  readonly mayRetry: boolean;
}
export type WritingCompletion =
  | { readonly status: "ready" | "superseded"; readonly text: string; readonly failureCode: null }
  | {
      readonly status: "outcome_unknown" | "failed" | "superseded";
      readonly text: null;
      readonly failureCode: string;
    };
export interface WritingAttemptRepository {
  find(target: WritingTarget, lock?: boolean): Promise<WritingTask | null>;
  latest(taskId: string): Promise<WritingAttempt | null>;
  claim(owner: WritingOwner): Promise<boolean>;
  renew(owner: WritingOwner): Promise<boolean>;
  register(owner: WritingOwner, request: WritingReservation): Promise<void>;
  observe(owner: WritingOwner, callId: string): Promise<boolean>;
  settle(owner: WritingOwner, callId: string, usageId: string, finishReason: string): Promise<boolean>;
  confirmUnexecuted(owner: WritingOwner, callId: string, receiptId: string): Promise<boolean>;
  finish(owner: WritingOwner, completion: WritingCompletion, expired?: boolean): Promise<boolean>;
}
