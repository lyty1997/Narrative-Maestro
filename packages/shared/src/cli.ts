/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：声明外部助手可获得的材料身份、提交权限和配对码范围。
 */

import { z } from "zod";
import { UuidSchema } from "./api/common.ts";

export const CliPairCodeSchema = z.string().regex(/^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/u);
export const CliKindSchema = z.enum(["discussion", "draft", "review_note"]);
export type CliKind = z.infer<typeof CliKindSchema>;
export const CliAllowSchema = z
  .array(CliKindSchema)
  .max(3)
  .refine((items) => new Set(items).size === items.length);
export const CliMaterialSchema = z.strictObject({
  kind: z.enum(["outline", "rule", "draft", "chapter"]),
  id: UuidSchema.toLowerCase(),
  revision: z.int().positive().max(2147483647)
});
export type CliMaterial = z.infer<typeof CliMaterialSchema>;
// 同一章节可以分别选定工作稿与正式版本，两种 revision 不可混算。
export const CliMaterialsSchema = z
  .array(CliMaterialSchema)
  .max(16)
  .refine((items) => new Set(items.map((m) => m.kind + ":" + m.id)).size === items.length);
export const CliGrantStateSchema = z.enum(["active", "revoked", "expired", "session_ended"]);
export type CliGrantState = z.infer<typeof CliGrantStateSchema>;
