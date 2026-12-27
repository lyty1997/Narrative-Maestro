/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：校验作者明确选择的计划与原章，以及历史列表和所选原件。
 */

import { z } from "zod";
import { UuidSchema } from "./common.ts";
import { OutlineNodeResourceSchema } from "./outlines.ts";
import { PostgresTextSchema } from "./postgres.ts";
import { GitRefSchema } from "./chapters.ts";
import { RuleResourceSchema } from "./rules.ts";

const revision = z.number().int().positive().max(2147483647);
export const PlanConfirmationSchema = z
  .object({ revision, chapter_id: UuidSchema.toLowerCase(), chapter_revision: revision })
  .strict();
export const PlanVersionSchema = PlanConfirmationSchema.extend({
  id: UuidSchema,
  kind: z.literal("chapter_plan"),
  material_id: UuidSchema,
  catalog_revision: revision,
  operation: z.literal("link"),
  source: z.literal("author"),
  created_at: z.iso.datetime(),
  restorable: z.boolean()
});
export type PlanVersionResource = z.infer<typeof PlanVersionSchema>;
export const PlanDetailSchema = PlanVersionSchema.extend({ original: RuleResourceSchema }).refine(
  (value) => value.original.id === value.material_id && value.original.revision === value.revision
);
export type PlanDetailResource = z.infer<typeof PlanDetailSchema>;

const name = PostgresTextSchema.refine((value) => value.trim().length > 0).optional();
export const MaterialKindSchema = z.enum(["manuscript", "outline", "chapter_plan"]);
export const KeepManuscriptSchema = z.strictObject({
  draft_revision: revision,
  chapter_revision: revision,
  git_ref: GitRefSchema.nullable(),
  name
});
export const KeepPlanSchema = z.strictObject({ revision, name });
const span = { start: z.int().nonnegative(), end: z.int().positive() };
export const SourceRangeSchema = z
  .union([
    z.strictObject({ ...span, source: z.enum(["author", "unknown"]) }),
    z.strictObject({
      ...span,
      source: z.enum(["writer", "external_cli"]),
      source_id: UuidSchema,
      source_start: z.int().nonnegative()
    })
  ])
  .refine((item) => item.end > item.start);
const Saved = z
  .strictObject({
    id: UuidSchema,
    kind: MaterialKindSchema,
    material_id: UuidSchema,
    revision,
    chapter_id: UuidSchema.nullable(),
    chapter_revision: revision.nullable(),
    catalog_revision: revision,
    operation: z.enum(["manual", "before_replace", "before_discard", "day_start", "checkpoint", "day_end"]),
    source: z.literal("author"),
    name: z.string().nullable(),
    snapshot_id: UuidSchema,
    created_at: z.iso.datetime(),
    restorable: z.boolean()
  })
  .refine((item) =>
    item.kind === "manuscript"
      ? item.chapter_id === item.material_id && item.chapter_revision !== null
      : item.chapter_id === null && item.chapter_revision === null
  );
export const MaterialEntrySchema = z.union([PlanVersionSchema, Saved]);
export type MaterialEntryResource = z.infer<typeof MaterialEntrySchema>;
const Manuscript = z
  .strictObject({
    chapter_id: UuidSchema,
    chapter_revision: revision,
    draft_revision: revision,
    version_id: UuidSchema.nullable(),
    git_ref: GitRefSchema.nullable(),
    content: PostgresTextSchema.nullable(),
    has_unpublished_draft: z.boolean(),
    draft_session_id: UuidSchema.nullable(),
    draft_base_chapter_revision: revision.nullable(),
    draft_base_git_ref: GitRefSchema.nullable()
  })
  .refine(
    (row) =>
      row.has_unpublished_draft === (row.draft_session_id !== null) &&
      (row.has_unpublished_draft
        ? row.content !== null
        : row.draft_base_chapter_revision === null && row.draft_base_git_ref === null) &&
      (row.version_id === null || row.git_ref !== null)
  );
export const SavedMaterialSchema = Saved.safeExtend({
  original: z.union([Manuscript, OutlineNodeResourceSchema, RuleResourceSchema.strict()]),
  source_ranges: z.array(SourceRangeSchema)
}).refine((value) => {
  const row = value.original;
  let text: string | null;
  if ("chapter_id" in row) {
    if (
      value.kind !== "manuscript" ||
      row.chapter_id !== value.material_id ||
      row.chapter_revision !== value.chapter_revision ||
      row.draft_revision !== value.revision
    )
      return false;
    text = row.content;
  } else {
    if (row.id !== value.material_id || row.revision !== value.revision) return false;
    if ("body" in row) {
      if (value.kind !== "outline") return false;
      text = row.body;
    } else {
      if (value.kind !== "chapter_plan") return false;
      text = row.detailed_outline;
    }
  }
  let cursor = 0;
  for (const span of value.source_ranges) {
    if (span.start !== cursor) return false;
    cursor = span.end;
  }
  return cursor === Array.from(text ?? "").length;
});
export type SavedMaterialResource = z.infer<typeof SavedMaterialSchema>;
