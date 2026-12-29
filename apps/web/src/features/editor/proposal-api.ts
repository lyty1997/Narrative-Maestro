/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：按当前账号和原章读取工作台、建议与原件，采纳只发送引用和本次选区。
 */

import {
  ChapterWorkbenchSchema,
  chapterWorkbenchPath,
  createUuidV7,
  DraftAdoptionReceiptSchema,
  DraftAdoptionRequestSchema,
  SavedMaterialSchema,
  UuidSchema,
  WritingResourceSchema
} from "@narrative-maestro/shared";
import { z } from "zod";
import { defineEndpoint, requestJson } from "../../api/client.ts";
import { createIdempotencyKey } from "../../api/idempotency.ts";
import { withQueryReadTimeout } from "../../api/query-cache.ts";
import type { ChapterRoute } from "../chapters/use-chapter-detail.ts";
import type { DraftPorts } from "./draft-transport.ts";
import { readOriginal, type Comparison } from "./proposal-model.ts";

const scope = z.strictObject({ projectId: UuidSchema, chapterId: UuidSchema });
const readPolicy = { csrf: "none", idempotency: "forbidden", response: "json" } as const;
const latest = defineEndpoint({
  method: "GET",
  path: ({ chapterId }) => chapterWorkbenchPath(chapterId, "adoptions"),
  requestSchema: scope,
  responseSchema: ChapterWorkbenchSchema,
  policy: readPolicy
});
const manuscript = defineEndpoint({
  method: "GET",
  path: ({ chapterId, projectId, id }) =>
    `/api/v1/projects/${projectId}/materials/manuscript/${chapterId}/versions/${id}`,
  requestSchema: scope.extend({ id: UuidSchema }),
  responseSchema: SavedMaterialSchema,
  policy: readPolicy
});
const writing = defineEndpoint({
  method: "GET",
  path: ({ projectId, id }) => `/api/v1/projects/${projectId}/director/writings/${id}`,
  requestSchema: scope.extend({ id: UuidSchema }),
  responseSchema: WritingResourceSchema,
  policy: readPolicy
});
const accept = defineEndpoint({
  method: "POST",
  path: ({ chapterId }) => `/api/v1/chapters/${chapterId}/draft/adoptions`,
  requestSchema: z.strictObject({ chapterId: UuidSchema, body: DraftAdoptionRequestSchema }),
  body: ({ body }) => body,
  responseSchema: DraftAdoptionReceiptSchema,
  policy: { csrf: "required", idempotency: "required", response: "json" }
});

export async function readLatest({ chapterId, projectId }: ChapterRoute, owner: AbortSignal) {
  return withQueryReadTimeout(owner, async (signal) => {
    const context = { signal, traceId: createUuidV7() };
    const { data } = await requestJson(latest, { input: { chapterId, projectId }, context });
    if (data.chapter_id !== chapterId || data.project_id !== projectId || data.last_adoption === undefined)
      throw new Error("无法核对最近采纳");
    if (data.last_adoption === null) return null;
    signal.throwIfAborted();
    const detail = await requestJson(manuscript, {
      input: { chapterId, projectId, id: data.last_adoption.before_version_id },
      context
    });
    return readOriginal(data, detail.data);
  });
}

export async function readCandidate({ chapterId, projectId }: ChapterRoute, id: string, owner: AbortSignal) {
  return withQueryReadTimeout(owner, async (signal) => {
    const { data } = await requestJson(writing, {
      input: { chapterId, projectId, id },
      context: { traceId: createUuidV7(), signal }
    });
    if (data.writing_id !== id || data.chapter_id !== chapterId) throw new Error("未取得本章的建议");
    return data;
  });
}

export function adoptionSender(preview: Comparison): DraftPorts["send"] {
  const idempotencyKey = createIdempotencyKey("chapter.draft.adopt");
  return async (write, signal, assertActive) => {
    const { state, candidate, source, target, action } = preview;
    if (
      !state.edit ||
      write.chapterId !== candidate.chapterId ||
      write.body.draft_content_temp !== preview.content
    )
      throw new Error("待采纳的原稿已经变化");
    const bytes = new TextEncoder().encode(state.edit.content);
    const sha = await crypto.subtle.digest("SHA-256", bytes);
    const base_sha256 = Array.from(new Uint8Array(sha), (b) => b.toString(16).padStart(2, "0")).join("");
    const body = {
      ...candidate.ref,
      ...state.snapshot.baseline,
      draft_session_id: write.body.draft_session_id,
      base_sha256,
      source,
      target,
      action,
      compared: true as const
    };
    const { data } = await requestJson(accept, {
      input: { chapterId: write.chapterId, body },
      context: { signal, idempotencyKey, traceId: write.traceId },
      assertActive
    });
    return data.draft;
  };
}
