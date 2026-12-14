/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：让恢复、保存和两种编辑面共用草稿正文约束。
 */

import { DraftPatchRequestSchema } from "@narrative-maestro/shared";

export function checkDraftText(source: string): string | null {
  const result = DraftPatchRequestSchema.shape.draft_content_temp.safeParse(source);
  if (result.success) return null;
  return result.error.issues.some((i) => i.code === "too_big")
    ? "正文超过 500,000 个 Unicode 码点。"
    : "正文含有不能保存的字符。";
}
