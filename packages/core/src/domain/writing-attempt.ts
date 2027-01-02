/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：为模拟与本机 Writer 提供派发和计量两端都必须执行的校验。
 */

import type { TenantDb } from "../db/transaction.ts";
import type { LlmUsageEventRecord } from "./records.ts";
export interface WritingReservation {
  readonly writerTaskId: string;
  readonly traceId: string;
  readonly tenantId: string;
  readonly userId: string;
  readonly projectId: string;
  readonly chapterId: string;
  readonly callId: string;
  readonly attemptNo: number;
  readonly provider: string;
  readonly model: string;
  readonly periodMonth: string;
  readonly maxInputTokens: number;
  readonly maxOutputTokens: number;
}
export interface WritingAttemptGuard {
  readonly number: 1 | 2;
  reserve(attempt: WritingReservation): Promise<void>;
  observe(callId: string): Promise<void>;
  settle(tx: TenantDb, usage: LlmUsageEventRecord, finishReason: string): Promise<void>;
}
