// @vitest-environment jsdom

/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：逐行还原双方字节、切换输入和浏览器工作量限度的独立反例。
 */

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { qk } from "../../apps/web/src/api/query-keys.ts";
import { CHAPTER, SHA } from "../helpers/writer-fixture.ts";
import { versionBody } from "../helpers/versions.ts";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { createElement } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { compareLines, type ComparisonLine } from "../../apps/web/src/features/versions/line-comparison.ts";
import { LocalComparison } from "../../apps/web/src/features/versions/local-comparison.tsx";
import { draftSamples } from "../helpers/draft-fixture.ts";

const base = { label: "正式版 A", markdown: "甲\r\n旧句\n原尾" };
const head = { label: "工作稿 B", markdown: draftSamples.known.draft_content_temp };
function recover(lines: readonly ComparisonLine[], side: "left" | "right"): string {
  const included = lines.filter((line) => line[side] !== null);
  return included
    .map((line, index) => {
      expect(line[side]).toBe(index + 1);
      return line.content + { LF: "\n", CRLF: "\r\n", 无换行: "" }[line.ending];
    })
    .join("");
}
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("#215 D6 先核对每个字节，再验证行的含义", () => {
  it.each([
    ["", "\n", ["added"]],
    ["旧\n", "", ["removed"]],
    ["中文\r\n", "中文\n", ["before", "after"]],
    ["甲", "甲\n", ["before", "after"]],
    [" \n\t\n旧\n", " \n\t\n新\n增", ["same", "same", "before", "after", "added"]],
    ["空一行\n\n旧\n", "空一行\n新", ["same", "before", "removed", "after"]],
    ["雨\n𠮷\n", "雨\n𠮷\r\n", ["same", "before", "after"]],
    ["甲\r乙", "甲乙", ["before", "after"]],
    ["é", "e\u0301", ["before", "after"]]
  ] as const)("起点 %j 与终点 %j", (before, after, expected) => {
    const result = compareLines(before, after);
    if (result.kind !== "compared") throw Error(result.kind);
    expect(result.lines.map((row) => row.kind)).toEqual(expected);
    expect(recover(result.lines, "left")).toBe(before);
    expect(recover(result.lines, "right")).toBe(after);
    const reverse = compareLines(after, before);
    if (reverse.kind !== "compared") throw Error(reverse.kind);
    expect(recover(reverse.lines, "left")).toBe(after);
    expect(recover(reverse.lines, "right")).toBe(before);
  });
  it.each(["", "\n", base.markdown, "𠮷".repeat(500000)])("原文完全相同 %#", (text) => {
    expect(compareLines(text, text)).toEqual({ kind: "equal" });
  });
  it("精确区分空行与无换行，不依赖颜色", () => {
    render(
      createElement(LocalComparison, {
        base: { ...base, markdown: "甲\r\n\n" },
        head: { ...head, markdown: "甲" }
      })
    );
    const view = within(screen.getByRole("list", { name: "逐行变化" }));
    for (const label of ["− 修改前", "＋ 修改后", "− 删除", "空行", "无换行", "LF", "CRLF"])
      expect(view.getByText(label)).toBeTruthy();
  });
  it("原文中的文字符号与空白标记在行内仍可辨认，原文不变", () => {
    const a = " \t\r\\";
    const b = "·⇥␍\\";
    const view = render(
      createElement(LocalComparison, { base: { ...base, markdown: a }, head: { ...head, markdown: b } })
    );
    const diff = Array.from(view.container.querySelectorAll("li code"), (n) => n.textContent);
    expect(diff[0]).not.toBe(diff[1]);
    expect(diff).toEqual(["·⇥␍\\\\", "\\·\\⇥\\␍\\\\"]);
    expect(Array.from(view.container.querySelectorAll("pre"), (n) => n.textContent)).toEqual([a, b]);
  });
  it("已存在的历史缓存不变，工作稿不创建任何历史条目", () => {
    const client = new QueryClient();
    try {
      const key = qk.chapterVersionContent(CHAPTER, SHA);
      const immutable = client.setQueryData(key, versionBody());
      const cache = client.getQueryCache();
      const listener = vi.fn();
      const dispose = cache.subscribe(listener);
      const view = render(
        createElement(QueryClientProvider, { client }, createElement(LocalComparison, { base, head }))
      );
      fireEvent.click(screen.getByRole("button", { name: "反向对比" }));
      view.unmount();
      dispose();
      expect(listener).not.toHaveBeenCalled();
      expect(cache.getAll().map((q) => q.queryKey)).toEqual([key]);
      expect(client.getQueryData(key)).toBe(immutable);
      expect(JSON.stringify(client.getQueryData(key))).not.toContain(head.markdown);
    } finally {
      client.clear();
    }
  });
  it("反向后同名换稿不沿用方向和旧结论，空串仍可查，零历史请求与存储读取", () => {
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);
    const read = vi.spyOn(Storage.prototype, "getItem");
    const view = render(createElement(LocalComparison, { base, head }));
    expect(screen.getByText("正式版 A → 工作稿 B")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "反向对比" }));
    expect(screen.getByText("工作稿 B → 正式版 A")).toBeTruthy();
    expect(screen.getAllByRole("listitem")[0]?.textContent).toContain("待比较");
    view.rerender(createElement(LocalComparison, { base, head: { ...head, markdown: "" } }));
    expect(screen.getByText("正式版 A → 工作稿 B")).toBeTruthy();
    expect(screen.getByText("工作稿 B · 原文（空文本）")).toBeTruthy();
    expect(screen.queryByText(/待比较/u)).toBeNull();
    expect(screen.queryByRole("textbox")).toBeNull();
    expect(fetch).not.toHaveBeenCalled();
    expect(read).not.toHaveBeenCalled();
  });
  it("受限无法得出完整结论时保留两边原文，缩小稿件后重新比较", () => {
    const many = "天\n".repeat(2000) + "尾";
    const view = render(createElement(LocalComparison, { base, head: { ...head, markdown: many } }));
    expect(screen.getByRole("alert").textContent).toMatch(/不完整.*2,000 行/u);
    expect([...view.container.querySelectorAll("pre")].map((n) => n.textContent)).toEqual([
      base.markdown,
      many
    ]);
    expect(screen.queryByRole("list")).toBeNull();
    view.rerender(createElement(LocalComparison, { base, head: { ...head, markdown: base.markdown } }));
    expect(screen.getByText(/完全相同/u)).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
  });
  it("检查规模、行数和编辑距离三个独立上限，不按 JS 字符串长度裁掉超长单行", () => {
    expect(compareLines("𠮷".repeat(1000000), "𠮷".repeat(500001)).kind).toBe("compared");
    expect(compareLines("𠮷".repeat(1000000) + "。", "")).toEqual({ kind: "limited", reason: "size" });
    expect(compareLines("\n".repeat(2000), "\n".repeat(1999)).kind).toBe("compared");
    expect(compareLines("\n".repeat(2001), "")).toEqual({ kind: "limited", reason: "lines" });
    expect(compareLines("", "a\n".repeat(401))).toEqual({ kind: "limited", reason: "work" });
    expect(compareLines("a\n".repeat(201), "b\n".repeat(201))).toEqual({ kind: "limited", reason: "work" });
  });
});
