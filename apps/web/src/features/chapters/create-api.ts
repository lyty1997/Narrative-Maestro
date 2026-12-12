/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：封装章节元数据幂等创建并核验响应属于冻结的创建请求。
 */

import {
  ChapterCreateRequestSchema,
  ChapterResourceSchema,
  UuidSchema,
  type ChapterResource
} from "@narrative-maestro/shared";
import { z } from "zod";

import { defineEndpoint, requestJson, type OperationIdentity } from "../../api/client.ts";

export const ChapterCreateBodySchema = z
  .strictObject({
    chapter_number: ChapterCreateRequestSchema.shape.chapter_number,
    title: ChapterCreateRequestSchema.shape.title,
    volume_id: UuidSchema.nullable(),
    rule_id: UuidSchema.nullable()
  })
  .refine((body) => (body.volume_id === null) === (body.rule_id === null), {
    error: "Rule 断言必须同时携带真实卷和规则 ID"
  });

export type ChapterCreateBody = Readonly<z.infer<typeof ChapterCreateBodySchema>>;

const ChapterCreateEndpointRequestSchema = z.strictObject({
  project_id: UuidSchema.refine((id) => id === id.toLowerCase()),
  body: ChapterCreateBodySchema
});

export const chapterCreateEndpoint = defineEndpoint({
  method: "POST",
  path: ({ project_id }) => `/api/v1/projects/${encodeURIComponent(project_id)}/chapters`,
  requestSchema: ChapterCreateEndpointRequestSchema,
  body: ({ body }) => body,
  responseSchema: ChapterResourceSchema,
  policy: { csrf: "required", idempotency: "required", response: "json" }
});

export class ChapterCreateResponseError extends Error {
  override readonly name = "ChapterCreateResponseError";
}

export function validateChapterCreateResponse(
  value: unknown,
  projectId: string,
  body: ChapterCreateBody
): Readonly<ChapterResource> {
  const chapter = ChapterResourceSchema.parse(value);
  if (
    chapter.project_id.toLowerCase() !== projectId.toLowerCase() ||
    chapter.chapter_number !== body.chapter_number ||
    chapter.title !== body.title ||
    (body.volume_id !== null && chapter.volume_id.toLowerCase() !== body.volume_id.toLowerCase()) ||
    chapter.status !== "BACKLOG" ||
    chapter.draft_substate !== null ||
    chapter.git_ref !== null ||
    chapter.revision !== 1 ||
    chapter.draft_revision !== 1 ||
    chapter.draft_updated_at !== null ||
    chapter.has_unpublished_draft ||
    chapter.latest_review !== undefined ||
    chapter.content_markdown !== undefined
  ) {
    throw new ChapterCreateResponseError("章节创建响应与冻结操作不一致");
  }
  return Object.freeze(chapter);
}

export async function submitChapterCreate(
  projectId: string,
  body: ChapterCreateBody,
  identity: OperationIdentity,
  assertActive: () => void
): Promise<Readonly<ChapterResource>> {
  if (!identity.idempotencyKey.startsWith("chapter.create:"))
    throw new TypeError("章节创建必须使用对应操作身份");
  const snapshot = Object.freeze(ChapterCreateBodySchema.parse(body));
  const response = await requestJson(chapterCreateEndpoint, {
    input: { project_id: projectId, body: snapshot },
    context: identity,
    assertActive
  });
  return validateChapterCreateResponse(response.data, projectId, snapshot);
}
