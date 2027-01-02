/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：声明外部助手可获得的材料身份、提交权限和作品分享码范围。
 */

import { z } from "zod";
import { UuidSchema } from "./api/common.ts";

export const CliPairCodeSchema = z.string().regex(/^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/u);
// 只表示该条记录的声明来源，不授予助手任何权限。未知值不能回退成通用助手。
export const CliExecutorSchema = z.enum([
  "codex",
  "codex_subagent",
  "antigravity",
  "claude_code",
  "external_agent"
]);
export type CliExecutor = z.infer<typeof CliExecutorSchema>;
export type CliAssistant = Exclude<CliExecutor, "codex_subagent">;

// 只约束逐条声明。实际的隔离、交接和复核由发起本轮委派的 Codex 主助手负责。
export function cliExecutorMatches(
  assistant: CliAssistant,
  op: "submit" | "director.reply",
  executor: CliExecutor | undefined
): boolean {
  return (
    executor === assistant ||
    (op === "director.reply" && assistant === "codex" && executor === "codex_subagent")
  );
}
const executorLabels: Readonly<Record<CliExecutor, string>> = {
  codex: "外部助手 · Codex",
  codex_subagent: "外部助手 · Codex 子代理",
  antigravity: "外部助手 · Antigravity",
  claude_code: "外部助手 · Claude Code",
  external_agent: "外部助手"
};
/** 仅供外部记录展示。旧记录没有声明时保留通用名称。 */
export function cliExecutorLabel(executor?: CliExecutor | null): string {
  return executor == null ? "外部助手" : executorLabels[executor];
}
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
