/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：校验账号与章节分区下独立的工作副本和最近发布备份。
 */

import {
  ChapterResourceSchema,
  GitRefSchema,
  PostgresTextSchema,
  UuidSchema
} from "@narrative-maestro/shared";
import { z } from "zod";
import type { ChapterPartition } from "../chapters/chapter-lock.ts";

const id = UuidSchema.refine((value) => value === value.toLowerCase());
const timestamp = z.number().int().nonnegative();
const basis = {
  chapter_revision: ChapterResourceSchema.shape.revision,
  base_git_ref: GitRefSchema.nullable(),
  draft_revision: ChapterResourceSchema.shape.draft_revision
};
export const LocalBasisSchema = z.object(basis);
export const LocalInputSchema = z.strictObject({
  ...basis,
  content: PostgresTextSchema,
  draft_session_id: id
});
const fields = {
  ...LocalInputSchema.shape,
  generation: id,
  auth_epoch: id,
  last_local_save_at: timestamp,
  attempts: z.number().int().nonnegative()
};
export const WorkingCopySchema = z.strictObject({
  ...fields,
  sync_status: z.enum(["pending_save", "sync_failed", "synced_to_l2"]),
  last_synced_at: timestamp.optional()
});
const backup = z.strictObject({
  ...fields,
  base_git_ref: GitRefSchema,
  sync_status: z.literal("committed_to_git"),
  last_synced_at: timestamp
});
export const LocalDraftSchema = z
  .strictObject({
    schema_version: z.literal(2),
    tenant_id: id,
    user_id: id,
    project_id: id,
    chapter_id: id,
    working: WorkingCopySchema.nullable(),
    backup: backup.nullable()
  })
  .refine((value) => !value.working || value.working.generation !== value.backup?.generation);

export type LocalDraftRecord = z.infer<typeof LocalDraftSchema>;
export type LocalInput = Readonly<z.infer<typeof LocalInputSchema>>;
export type LocalBasis = Omit<LocalInput, "content" | "draft_session_id">;
export type WorkingCopy = Readonly<z.infer<typeof WorkingCopySchema>>;
export type PublishedBackup = Readonly<z.infer<typeof backup>>;
export interface LocalCopies {
  readonly kind: "ready";
  /** 发放这次读取的账号和登录代次。仅保存在内存中，原稿的 auth_epoch 仍是写入时的值。 */
  readonly scope: ChapterPartition;
  readonly working: WorkingCopy | null;
  readonly backup: PublishedBackup | null;
}

export function emptyLocalDraft(scope: ChapterPartition): LocalDraftRecord {
  return {
    schema_version: 2,
    tenant_id: scope.tenantId,
    user_id: scope.userId,
    project_id: scope.projectId,
    chapter_id: scope.chapterId,
    working: null,
    backup: null
  };
}
