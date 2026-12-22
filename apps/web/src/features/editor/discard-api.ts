/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：按作者所见版本冻结丢弃或撤销请求，核验真实清理与无稿响应。
 */

import {
  createUuidV7,
  DraftDiscardRequestSchema,
  DraftDiscardResponseSchema,
  UuidSchema,
  type DraftDiscardRequest,
  type DraftDiscardResponse
} from "@narrative-maestro/shared";
import { z } from "zod";
import { defineEndpoint, requestJson, type RequestGuard } from "../../api/client.ts";
import { createIdempotencyKey, type IdempotencyKey } from "../../api/idempotency.ts";
import type { EditorSnapshot } from "./startup.ts";

const endpoint = defineEndpoint({
  method: "POST",
  path: ({ chapter_id }) => "/api/v1/chapters/" + chapter_id + "/draft/discard",
  requestSchema: z.strictObject({
    chapter_id: UuidSchema.refine((id) => id === id.toLowerCase()),
    body: DraftDiscardRequestSchema
  }),
  body: ({ body }) => body,
  responseSchema: DraftDiscardResponseSchema,
  policy: { csrf: "required", idempotency: "required", response: "json" }
});

export interface DiscardOperation {
  readonly chapterId: string;
  readonly body: Readonly<DraftDiscardRequest>;
  readonly identity: Readonly<{ traceId: string; idempotencyKey: IdempotencyKey }>;
}

export function freezeDiscard(seen: EditorSnapshot, undo = false): DiscardOperation {
  return Object.freeze({
    chapterId: seen.scope.chapterId,
    body: Object.freeze(
      DraftDiscardRequestSchema.parse(undo ? seen.baseline : { draft_revision: seen.baseline.draft_revision })
    ),
    identity: Object.freeze({
      traceId: createUuidV7(),
      idempotencyKey: createIdempotencyKey("chapter.draft.discard")
    })
  });
}

export async function sendDiscard(
  operation: DiscardOperation,
  signal: AbortSignal,
  assertActive: RequestGuard
): Promise<Readonly<DraftDiscardResponse>> {
  const { data } = await requestJson(endpoint, {
    input: { chapter_id: operation.chapterId, body: operation.body },
    context: { ...operation.identity, signal },
    assertActive
  });
  return Object.freeze(data);
}

export function confirmsDiscard(seen: EditorSnapshot, receipt: Readonly<DraftDiscardResponse>): boolean {
  const exists = seen.draft.has_unpublished_draft;
  return (
    DraftDiscardResponseSchema.safeParse(receipt).success &&
    receipt.chapter_id.toLowerCase() === seen.scope.chapterId &&
    receipt.discarded === exists &&
    receipt.draft_revision === seen.baseline.draft_revision + (exists ? 1 : 0)
  );
}
