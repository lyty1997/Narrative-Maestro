/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：校验网页的单书授权以及本机工具能查到的授权清单，不返回签发凭据。
 */

import { z } from "zod";
import { CliAllowSchema, CliGrantStateSchema, CliMaterialsSchema, CliPairCodeSchema } from "../cli.ts";
import { IsoDateSchema, UuidSchema } from "./common.ts";
import { PostgresTextSchema } from "./postgres.ts";

export const CliGrantRequestSchema = z
  .strictObject({
    pair_code: CliPairCodeSchema,
    question: PostgresTextSchema.refine((text) => text.trim().length > 0 && Array.from(text).length <= 4000),
    materials: CliMaterialsSchema,
    allow: CliAllowSchema,
    chapter_id: UuidSchema.toLowerCase().optional()
  })
  .refine((input) => {
    if (!input.chapter_id && input.allow.some((kind) => kind !== "discussion")) return false;
    return (
      !input.allow.includes("review_note") ||
      input.materials.some((m) => (m.kind === "draft" || m.kind === "chapter") && m.id === input.chapter_id)
    );
  });
export type CliGrantRequest = z.infer<typeof CliGrantRequestSchema>;
export const CliGrantSchema = z.strictObject({
  scope: z.literal("project"),
  grant_id: UuidSchema,
  project_id: UuidSchema,
  title: z.string(),
  chapter_id: UuidSchema.nullable(),
  materials: CliMaterialsSchema,
  allow: CliAllowSchema,
  state: CliGrantStateSchema,
  created_at: IsoDateSchema,
  expires_at: IsoDateSchema,
  basis_id: UuidSchema
});
export type CliGrant = z.infer<typeof CliGrantSchema>;
export const CliStatusSchema = CliGrantSchema.extend({ state: z.literal("active") });
export type CliStatus = z.infer<typeof CliStatusSchema>;
export const CliRevokeRequestSchema = z.strictObject({});
