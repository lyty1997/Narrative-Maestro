/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：验证采纳的码点边界及请求约束，避免同句和 UTF-16 代理项产生歧义。
 */

import { expect, it } from "vitest";
import { createUuidV7, DraftAdoptionRequestSchema, utf16Range } from "@narrative-maestro/shared";

it("以每个 Unicode 码点作为锚点，包含组合字符、换行与末尾插入，不擅自夹取越界值", () => {
  const text = "门🔑后\r\n🗝️𠮷e\u0301";
  const points = Array.from(text);
  for (let start = 0; start <= points.length; start++)
    for (let end = start; end <= points.length; end++) {
      const actual = utf16Range(text, { start, end });
      expect(actual).toEqual({
        start: points.slice(0, start).join("").length,
        end: points.slice(0, end).join("").length
      });
    }
  for (const [start, end] of [
    [0, 11],
    [4, 3],
    [-1, 1],
    [0, 1.5]
  ] as const)
    expect(utf16Range(text, { start, end })).toBeNull();
  expect(utf16Range("", { start: 0, end: 0 })).toEqual({ start: 0, end: 0 });
});

it("提交范围和完整依据，禁止越权更改候选正文或署名", () => {
  const input = {
    writing_id: createUuidV7(),
    draft_session_id: createUuidV7(),
    base_git_ref: null,
    base_sha256: "a".repeat(64),
    draft_revision: 2,
    chapter_revision: 1,
    action: "insert",
    target: { start: 3, end: 3 },
    source: { start: 1, end: 2 }
  };
  expect(DraftAdoptionRequestSchema.parse(input)).toEqual(input);
  for (const change of [
    { compared: false },
    { candidate: "自报" },
    { source_id: createUuidV7() },
    { draft_revision: 0 },
    { base_sha256: "" },
    { base_git_ref: undefined },
    { action: "approve" }
  ])
    expect(DraftAdoptionRequestSchema.safeParse({ ...input, ...change }).success).toBe(false);
});
