/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：约束主回复与唯一写作请求的归属和读取。
 */

import type { WritingAction, WritingBasis, WritingPlan } from "../domain/director-writing.ts";
import type { TenantContext } from "../context.ts";
export interface WritingRequest extends Pick<TenantContext, "tenantId" | "userId"> {
  readonly id: string;
  readonly projectId: string;
  readonly chapterId: string;
  readonly conversationId: string;
  readonly replyId: string;
  readonly writerTaskId: string;
  readonly traceId: string;
  readonly action: WritingAction;
  readonly basis: WritingBasis;
  readonly plan: WritingPlan;
}
export interface WritingRepository {
  enqueue(request: WritingRequest): Promise<void>;
  matchesReply(projectId: string, replyId: string, writingId: string): Promise<boolean>;
  linkedPlan(projectId: string, chapterId: string): Promise<{ linkId: string; id: string } | null>;
  preceding(
    projectId: string,
    chapterId: string,
    mode: "share" | "snapshot"
  ): Promise<{ readonly first: boolean; readonly previous: WritingBasis["previous"] }>;
}
