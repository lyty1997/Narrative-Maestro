/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：冻结作者确认的回退请求，核实首次与同键重放的版本回执。
 */

import {
  ChapterRevertRequestSchema,
  ChapterVersionResourceSchema,
  createUuidV7,
  UuidSchema,
  type ChapterRevertRequest,
  type ChapterVersionResource
} from "@narrative-maestro/shared";
import { z } from "zod";
import { defineEndpoint, requestJson, type RequestGuard } from "../../api/client.ts";
import { createIdempotencyKey, type IdempotencyKey } from "../../api/idempotency.ts";
import type { ChapterRoute } from "../chapters/use-chapter-detail.ts";
import type { ReviewSubmissionFields } from "../chapters/review-submission-policy.ts";
import type { RevertProposal } from "./revert-authority.ts";

const endpoint = defineEndpoint({
  method: "POST",
  path: ({ chapter_id }) => "/api/v1/chapters/" + chapter_id + "/revert",
  requestSchema: z.strictObject({
    chapter_id: UuidSchema.refine((id) => id === id.toLowerCase()),
    body: ChapterRevertRequestSchema
  }),
  body: ({ body }) => body,
  responseSchema: ChapterVersionResourceSchema.strict(),
  policy: { csrf: "required", idempotency: "required", response: "json" }
});

export interface RevertOperation extends ChapterRoute {
  readonly revision: number;
  readonly previous: string | null;
  readonly previousStatus: RevertProposal["chapter"]["status"];
  readonly targetMarkdown: string;
  readonly body: Readonly<ChapterRevertRequest>;
  readonly identity: Readonly<{ traceId: string; idempotencyKey: IdempotencyKey }>;
}

export class RevertInputError extends Error {
  override readonly name = "RevertInputError";
}

// 两个送审分支使用同一说明字段。直接复用共享校验，避免按 UTF-16 长度提前拒绝非 BMP 字符。
const messageSchema = ChapterRevertRequestSchema.options[0].shape.commit_message;

export function revertMessage(subject: string): string {
  const value = subject.trim();
  const message = "[author] revert: " + value;
  const parsed = messageSchema.safeParse(message);
  if (!value || /[\r\n]/u.test(value) || !parsed.success)
    throw new RevertInputError("请填写一行有效的恢复说明，连同前缀最长 160 个字符。");
  return parsed.data;
}

export function freezeRevert(
  route: ChapterRoute,
  proposal: RevertProposal,
  subject: string,
  fields: ReviewSubmissionFields
): RevertOperation {
  const { chapter, target } = proposal;
  const body = ChapterRevertRequestSchema.parse({
    chapter_revision: chapter.revision,
    target_sha: target.sha,
    commit_message: revertMessage(subject),
    ...fields
  });
  return Object.freeze({
    projectId: route.projectId,
    chapterId: route.chapterId,
    revision: chapter.revision,
    previous: chapter.git_ref,
    previousStatus: chapter.status,
    targetMarkdown: target.content_markdown,
    body: Object.freeze(body),
    identity: Object.freeze({
      traceId: createUuidV7(),
      idempotencyKey: createIdempotencyKey("chapter.revert")
    })
  });
}

/** 同内容短路可能返回任意原始来源。变更只能产生一份新的前向版本。 */
export async function sendRevert(
  operation: RevertOperation,
  signal: AbortSignal,
  assertActive: RequestGuard
): Promise<Readonly<ChapterVersionResource>> {
  const { data } = await requestJson(endpoint, {
    input: { chapter_id: operation.chapterId, body: operation.body },
    context: { ...operation.identity, signal },
    assertActive
  });
  if (
    data.chapter_id.toLowerCase() !== operation.chapterId ||
    data.message !== operation.body.commit_message ||
    (data.sha !== operation.previous && (data.source !== "revert" || data.sha === operation.body.target_sha))
  )
    throw new Error("回退响应与章节或提交方向不一致。");
  return Object.freeze(data);
}
