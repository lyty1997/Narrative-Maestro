/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：用基础改动和 Unicode 边界约束重审建议与作者版本备注。
 */

import { describe, it, expect } from "vitest";
import { manualSubject, publishMessage } from "../../apps/web/src/features/editor/publish-api.ts";
import { suggestReview } from "../../apps/web/src/features/editor/publish-suggestion.ts";

describe("#213 可选重审建议", () => {
  it.each([
    ["", "", 0],
    ["\r\n* 𠮷\r\n", "\r\n* 𠮷\r\n", 0],
    ["甲", "乙", 1],
    ["a𠮷b", "a𠮸b", 1],
    ["a𠮷b", "a𡂷b", 1],
    ["e\u0301", "é", 2],
    ["a\nb\n", "a\r\nb\r\n", 2],
    ["关灯\n\n雨停", "开灯\n\n雨歇", 2],
    ["", "𠮷".repeat(200), 200],
    ["雨".repeat(200), "", 200]
  ] as const)("小改不建议 %#", (before, after, characters) => {
    expect(suggestReview(before, after)).toMatchObject({ characters, reason: null });
  });
  it.each([
    ["", "𠮷".repeat(201), "200 字"],
    ["雨".repeat(201), "", "200 字"],
    ["a\n\nb\n\nc", "A\n\nB\n\nC", "段"],
    ["a\r\nb\r\nc", "", "段"],
    ["海风", "“海风”", "对话"],
    ["「夜」", "「昼」", "对话"],
    ['"声"', "声", "对话"],
    ["林明说道。", "陆衡说道。", "人物名"],
    ["Anna asked.", "Rose asked.", "人物名"],
    ["水".repeat(2000), "山".repeat(2000), "比较未完成"]
  ])("新增、删除、替换和比较预算 %#", (before, after, reason) => {
    expect(suggestReview(before, after).reason).toContain(reason);
  });
  it("长篇中间改一个非 BMP 字不受两端已有对话影响", () => {
    const a = "甲".repeat(249990);
    expect(suggestReview("“夜”\r\n" + a + "𠮷" + a, "“夜”\r\n" + a + "𠮸" + a)).toEqual({
      characters: 1,
      paragraphs: 1,
      reason: null
    });
  });
});

describe("#213 原始版本备注", () => {
  it("本地小时分钟补零，普通发布使用 edit", () => {
    expect(manualSubject(new Date(2026, 1, 2, 7, 4))).toBe("Manual edit at 07:04");
    expect(publishMessage("APPROVED", "  备注 ", false)).toBe("[author] edit: 备注");
    expect(publishMessage("APPROVED", "说明", true)).toBe(
      "[author] re-review: 说明 (re-review after approved)"
    );
  });
  it.each(["", " ", "a\nb", "a\rb", "\u0000", "\ud800"])("拒绝损坏或非法的单行内容 %#", (text) => {
    expect(() => publishMessage("USER_REVIEW", text, false)).toThrow("一行有效备注");
  });
  it.each([false, true])("按共享约束核实前缀和整个备注 %s", (submit) => {
    const prefix = publishMessage("USER_REVIEW", "a", submit).slice(0, -1);
    const text = "𠮷".repeat(160 - prefix.length);
    expect(publishMessage("USER_REVIEW", text, submit)).toBe(prefix + text);
    expect(() => publishMessage("USER_REVIEW", text + "𠮷", submit)).toThrow(
      `最多可写 ${160 - prefix.length} 个字符`
    );
  });
});
