/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：构造一次完整草稿写入，核实回执对应发出时的章节、引用和草稿版本。
 */

import {
  createUuidV7,
  DraftPatchRequestSchema,
  DraftPatchResponseSchema,
  UuidSchema,
  type DraftPatchRequest,
  type DraftPatchResponse
} from "@narrative-maestro/shared";
import { z } from "zod";
import { defineEndpoint, requestJson, type RequestGuard } from "../../api/client.ts";
import type { EditorRead, EditorSnapshot } from "./startup.ts";

const endpoint = defineEndpoint({
  method: "PATCH",
  path: ({ chapter_id }) => "/api/v1/chapters/" + chapter_id + "/draft",
  requestSchema: z.strictObject({
    chapter_id: UuidSchema.refine((value) => value === value.toLowerCase()),
    body: DraftPatchRequestSchema
  }),
  body: ({ body }) => body,
  responseSchema: DraftPatchResponseSchema,
  policy: { csrf: "required", idempotency: "forbidden", response: "json" }
});

export interface DraftWrite {
  readonly chapterId: string;
  readonly traceId: string;
  readonly body: Readonly<DraftPatchRequest>;
}

export interface DraftPorts {
  readonly onSessionRetired?: (listener: () => void) => () => void;
  readonly current: (expected: EditorSnapshot) => boolean;
  readonly send: (
    write: DraftWrite,
    signal: AbortSignal,
    guard: RequestGuard
  ) => Promise<Readonly<DraftPatchResponse>>;
  readonly reread: (signal: AbortSignal, traceId: string) => Promise<EditorRead>;
}

export function draftWrite(
  snapshot: EditorSnapshot,
  content: string,
  session: string,
  intent: "save" | "adopt"
): DraftWrite {
  const body = DraftPatchRequestSchema.parse({
    ...snapshot.baseline,
    draft_content_temp: content,
    draft_session_id: session,
    client_updated_at: new Date().toISOString(),
    ...(intent === "adopt" ? { adopt_current_base: true } : {})
  });
  return Object.freeze({
    chapterId: snapshot.scope.chapterId,
    traceId: createUuidV7(),
    body: Object.freeze(body)
  });
}

export function confirmsDraft(write: DraftWrite, receipt: Readonly<DraftPatchResponse>): boolean {
  const { body } = write;
  return (
    DraftPatchResponseSchema.safeParse(receipt).success &&
    receipt.chapter_id.toLowerCase() === write.chapterId &&
    receipt.draft_revision === body.draft_revision + 1 &&
    receipt.draft_base_chapter_revision === body.chapter_revision &&
    receipt.draft_base_git_ref === body.base_git_ref
  );
}

export const sendDraft: DraftPorts["send"] = async (write, signal, assertActive) => {
  const { data } = await requestJson(endpoint, {
    input: { chapter_id: write.chapterId, body: write.body },
    context: { traceId: write.traceId, signal },
    assertActive
  });
  return Object.freeze(data);
};
