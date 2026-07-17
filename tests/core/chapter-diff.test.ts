/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：验证章节文本差异的核心行为、类型契约与回归场景。
 */

/**
 * computeUnifiedDiff 单元测试（A.11-P4 / chapter-publish-spec §5.1）：纯函数，不连 PG/Gitea。
 *
 * 锁死三组契约不变量（对应 review P1/P2）：
 * ① 增删行**精确**计数（toBe，非 >=）——含纯增 / 纯删 / 混合 / 内容相同(0/0)；
 * ② 以 `--`/`++` 开头的正文行（markdown 水平线 `---`、front-matter `---`/TOML `+++`）不被少计
 *    （旧「文本前缀 + 三连号排除」实现会把删行 `----`、增行 `+++…` 误当文件头排除 → 系统性少计）；
 * ③ 截断：> 1e6 字符时 diffUnified 切到 1e6 且 diff_truncated=true，而增删行统计取**截断前全量**（§5.1-3）。
 */
import { describe, expect, it } from "vitest";

import { computeUnifiedDiff } from "@narrative-maestro/core";

describe("computeUnifiedDiff（A.11-P4 版本 diff）", () => {
  it("内容相同 → 0/0 + 不截断 + 头部带两版标签", () => {
    const d = computeUnifiedDiff("同样的正文\n", "同样的正文\n", "shaBASE", "shaHEAD");
    expect(d.addedLines).toBe(0);
    expect(d.removedLines).toBe(0);
    expect(d.truncated).toBe(false);
    expect(d.diffUnified).toContain("shaBASE");
    expect(d.diffUnified).toContain("shaHEAD");
  });

  it("纯新增 → addedLines 精确、removedLines=0", () => {
    const d = computeUnifiedDiff("a\n", "a\nb\nc\n", "base", "head");
    expect(d.addedLines).toBe(2); // +b +c
    expect(d.removedLines).toBe(0);
  });

  it("纯删除 → removedLines 精确、addedLines=0", () => {
    const d = computeUnifiedDiff("a\nb\nc\n", "a\n", "base", "head");
    expect(d.addedLines).toBe(0);
    expect(d.removedLines).toBe(2); // -b -c
  });

  it("混合改动 → 增删各精确（toBe，捕获偏多/偏少回归）", () => {
    const d = computeUnifiedDiff("line1\nline2\n", "line1\nline2 changed\nline3\n", "base", "head");
    expect(d.addedLines).toBe(2); // +line2 changed / +line3
    expect(d.removedLines).toBe(1); // -line2
  });

  it("正文以 `--`/`++` 开头的行不被少计（markdown 水平线 `---` / `+++` 分隔符回归）", () => {
    // 删一行 `---`（markdown HR）+ 删一行 `--foo`；增一行 `+++bar`：旧实现三者都被三连号排除规则误判为 0。
    const base = "keep\n---\n--foo\n";
    const head = "keep\n+++bar\n";
    const d = computeUnifiedDiff(base, head, "base", "head");
    expect(d.removedLines).toBe(2); // ---、--foo 都要计
    expect(d.addedLines).toBe(1); // +++bar 要计
  });

  it("超 1e6 字符 → 截断到 1e6 + diff_truncated=true，增删行取截断前全量", () => {
    // base 空、head 为 N 行长行 → N 个新增行。用「长行 + 少行数」越过 1e6（避免几十万行 diff 拖慢测试）：
    // 每新增行在 unified 体里约 102 字符（'+' + 100 'x' + '\n'），N=12000 → 全量 patch ≈ 1.22M > 1e6；
    // 截断后文本仅容 ~9.8k 行，故断言 addedLines===N(12000) 才能证明「统计取截断前全量」而非切后行数。
    const n = 12_000;
    const head = `${"x".repeat(100)}\n`.repeat(n);
    const d = computeUnifiedDiff("", head, "base", "head");
    expect(d.truncated).toBe(true);
    expect(d.diffUnified.length).toBe(1_000_000); // 恰好切到上限
    expect(d.addedLines).toBe(n); // 统计是截断前全量，不是切后文本里的行数
    expect(d.removedLines).toBe(0);
  });

  it("未超限（小 diff）→ 不截断、diffUnified 不被切", () => {
    const d = computeUnifiedDiff("a\n", "b\n", "base", "head");
    expect(d.truncated).toBe(false);
    expect(d.diffUnified.length).toBeLessThan(1_000_000);
  });
});
