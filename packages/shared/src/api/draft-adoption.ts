/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：限定作者选定的原稿、候选和区间，只回传采纳及留稿凭据。
 */

import { z } from "zod";
import { UuidSchema } from "./common.ts";
import { DraftPatchRequestSchema, DraftPatchResponseSchema } from "./chapters.ts";

const range = z.strictObject({ start: z.int().nonnegative(), end: z.int().nonnegative() });
const base = DraftPatchRequestSchema.shape;
const request = z.strictObject({
  chapter_revision: base.chapter_revision,
  draft_revision: base.draft_revision,
  base_git_ref: base.base_git_ref,
  draft_session_id: base.draft_session_id,
  base_sha256: z.string().regex(/^[0-9a-f]{64}$/u),
  action: z.enum(["replace", "insert"]),
  source: range.refine((r) => r.end > r.start),
  target: range.refine((r) => r.end >= r.start),
  compared: z.literal(true).optional()
});
export const DraftAdoptionRequestSchema = z.union([
  request.extend({ writing_id: UuidSchema }),
  request.extend({ cli_contribution_id: UuidSchema })
]);
export type DraftAdoptionRequest = z.infer<typeof DraftAdoptionRequestSchema>;
export const DraftAdoptionReceiptSchema = z.strictObject({
  adoption_id: UuidSchema,
  before_version_id: UuidSchema,
  draft: DraftPatchResponseSchema
});
export type DraftAdoptionReceipt = z.infer<typeof DraftAdoptionReceiptSchema>;
