/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：只从已同步的草稿构建发布意图，校验首次与同键重放的版本回执。
 */

import {
  ChapterPublishRequestSchema,
  ChapterVersionResourceSchema,
  createUuidV7,
  UuidSchema,
  type ChapterPublishRequest,
  type ChapterVersionResource
} from "@narrative-maestro/shared";
import { z } from "zod";
import { defineEndpoint, requestJson, type RequestGuard } from "../../api/client.ts";
import { createIdempotencyKey, type IdempotencyKey } from "../../api/idempotency.ts";
import type { ReviewSubmissionFields } from "../chapters/review-submission-policy.ts";
import type { ChapterRoute } from "../chapters/use-chapter-detail.ts";
import type { EditorSnapshot } from "./startup.ts";
import type { SavedDraft } from "./sync-state.ts";

const endpoint = defineEndpoint({
  method: "POST",
  path: ({ chapter_id }) => "/api/v1/chapters/" + chapter_id + "/publish",
  requestSchema: z.strictObject({
    chapter_id: UuidSchema.refine((id) => id === id.toLowerCase()),
    body: ChapterPublishRequestSchema
  }),
  body: ({ body }) => body,
  responseSchema: ChapterVersionResourceSchema.strict(),
  policy: { csrf: "required", idempotency: "required", response: "json" }
});

export interface PublishOperation extends ChapterRoute {
  readonly revision: number;
  readonly previousStatus: EditorSnapshot["status"];
  readonly authorId: string;
  readonly body: Readonly<ChapterPublishRequest>;
  readonly identity: Readonly<{ traceId: string; idempotencyKey: IdempotencyKey }>;
}

export class PublishInputError extends Error {
  override readonly name = "PublishInputError";
}

export function manualSubject(at: Date): string {
  const pad = (value: number) => String(value).padStart(2, "0");
  return "Manual edit at " + pad(at.getHours()) + ":" + pad(at.getMinutes());
}

export function publishMessage(status: EditorSnapshot["status"], subject: string, submit: boolean): string {
  const note = subject.trim();
  const prefix = submit ? "[author] re-review: " : "[author] edit: ";
  const suffix = submit && status === "APPROVED" ? " (re-review after approved)" : "";
  const message = prefix + note + suffix;
  const result = ChapterPublishRequestSchema.options[0].shape.commit_message.safeParse(message);
  if (!result.success && result.error.issues.some((issue) => issue.code === "too_big"))
    throw new PublishInputError(`这条备注最多可写 ${160 - prefix.length - suffix.length} 个字符。`);
  if (!note || /[\r\n]/u.test(note) || !result.success)
    throw new PublishInputError("请填写一行有效备注，也可以留空使用默认备注。");
  return result.data;
}

export function freezePublish(
  saved: SavedDraft,
  message: string,
  fields: ReviewSubmissionFields
): PublishOperation {
  const { scope, status, baseline } = saved.snapshot;
  const body = ChapterPublishRequestSchema.parse({ ...baseline, commit_message: message, ...fields });
  return Object.freeze({
    projectId: scope.projectId,
    chapterId: scope.chapterId,
    revision: baseline.chapter_revision,
    previousStatus: status,
    authorId: scope.userId,
    body: Object.freeze(body),
    identity: Object.freeze({
      traceId: createUuidV7(),
      idempotencyKey: createIdempotencyKey("chapter.publish")
    })
  });
}

export async function sendPublish(
  operation: PublishOperation,
  signal: AbortSignal,
  assertActive: RequestGuard
): Promise<Readonly<ChapterVersionResource>> {
  const { data } = await requestJson(endpoint, {
    input: { chapter_id: operation.chapterId, body: operation.body },
    context: { ...operation.identity, signal },
    assertActive
  });
  // 原版重用时来源仍可能是 Writer 或回退。回执展示本次备注，历史列表仍展示原备注。
  if (
    data.chapter_id.toLowerCase() !== operation.chapterId ||
    data.message !== operation.body.commit_message ||
    (data.sha !== operation.body.base_git_ref &&
      (data.source !== "author" || data.author_user_id?.toLowerCase() !== operation.authorId))
  )
    throw new Error("版本回执与所保存的章节或操作不一致。");
  return Object.freeze(data);
}
