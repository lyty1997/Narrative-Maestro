/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：实现章节文本差异流程及其业务不变量。
 */

/**
 * 章节版本 diff 计算（A.11-P4 / chapter-publish-spec §5.1）。
 *
 * 为什么在 TS 端算：Gitea 1.24.6 `/compare` 只返回 commit 列表、不返回 diff 文本（D11）。章节是单文件，
 * service 取两版正文后在此用 jsdiff（`diff` 包，MIT 零运行时依赖）算 unified diff + 增删行统计。
 *
 * 截断：`diff_unified` 出站上限 1e6 字符（m1-api-contract §1.5）。超限截断并置 truncated=true；
 * 增删行统计取**截断前**的全量值（统计比文本更紧凑，截断不应丢失计数语义，§5.1-3）。
 */
import { createTwoFilesPatch, structuredPatch } from "diff";

// diff_unified 出站最大字符数（与 ChapterDiffResourceSchema.diff_unified 的 .max(1_000_000) 一致）。
const MAX_DIFF_CHARS = 1_000_000;

export interface ComputedDiff {
  // 标准 unified diff 文本（已按需截断）。
  readonly diffUnified: string;
  // 新增行数（diff 中 `+` 开头、非 `+++` 头）。统计取截断前全量。
  readonly addedLines: number;
  // 删除行数（diff 中 `-` 开头、非 `---` 头）。统计取截断前全量。
  readonly removedLines: number;
  // 是否因超 1e6 字符被截断。
  readonly truncated: boolean;
}

/**
 * 计算 base→head 两版正文的 unified diff。baseLabel/headLabel 进 diff 头（`--- baseLabel` / `+++ headLabel`），
 * service 传两版的 sha 作标签便于排障。内容相同 → 无 hunk（addedLines=removedLines=0）。
 */
export function computeUnifiedDiff(
  baseContent: string,
  headContent: string,
  baseLabel: string,
  headLabel: string
): ComputedDiff {
  // unified 文本（展示用）：createTwoFilesPatch 头部带 `--- baseLabel` / `+++ headLabel`。第 5/6 参为空 header。
  const full = createTwoFilesPatch(baseLabel, headLabel, baseContent, headContent, "", "");
  // 增删行统计走 structuredPatch 的 hunk.lines（不含 `Index:`/`===`/`--- label`/`+++ label`/`@@` 等文件头与标签）：
  // hunk 体内每行恒带 1 字符前缀（' '=上下文 / '+'=新增 / '-'=删除 / '\'=无换行标记），按首字符计数即可。
  // 不能扫 full 文本用「+ 排除 +++ / - 排除 ---」判别——正文里以 `--`/`++` 开头的行（markdown 水平线 `---`、
  // front-matter `---`/TOML `+++` 分隔符）删行会变 `----`、增行变 `+++…`，被三连号排除规则系统性少计（review P2）。
  const patch = structuredPatch(baseLabel, headLabel, baseContent, headContent, "", "");
  let addedLines = 0;
  let removedLines = 0;
  for (const hunk of patch.hunks) {
    for (const line of hunk.lines) {
      if (line.startsWith("+")) {
        addedLines += 1;
      } else if (line.startsWith("-")) {
        removedLines += 1;
      }
    }
  }
  const truncated = full.length > MAX_DIFF_CHARS;
  return {
    diffUnified: truncated ? full.slice(0, MAX_DIFF_CHARS) : full,
    addedLines,
    removedLines,
    truncated
  };
}
