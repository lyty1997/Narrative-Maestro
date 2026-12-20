/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：验证采纳的码点边界及请求约束，避免同句和 UTF-16 代理项产生歧义。
 */

import { expect, it } from "vitest";
import {
  createUuidV7,
  LastAdoptionSchema,
  DraftAdoptionRequestSchema,
  utf16Range
} from "@narrative-maestro/shared";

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

it("外部交付和站内建议只能保留其一，提交和重登查回使用相同规则", () => {
  const input = {
    chapter_revision: 1,
    draft_revision: 2,
    base_git_ref: null,
    draft_session_id: createUuidV7(),
    base_sha256: "a".repeat(64),
    action: "insert",
    target: { start: 0, end: 0 },
    source: { start: 0, end: 2 }
  };
  const history = {
    adoption_id: createUuidV7(),
    before_version_id: createUuidV7(),
    chapter_revision: 1,
    draft_revision: 3
  };
  const writing_id = createUuidV7(),
    cli_contribution_id = createUuidV7();
  for (const ref of [{ writing_id }, { cli_contribution_id }]) {
    expect(DraftAdoptionRequestSchema.parse({ ...input, ...ref })).toEqual({ ...input, ...ref });
    expect(LastAdoptionSchema.parse({ ...history, ...ref })).toEqual({ ...history, ...ref });
  }
  for (const ref of [
    {},
    { cli_contribution_id, writing_id },
    { cli_contribution_id, source_ranges: [] },
    { cli_contribution_id: null }
  ]) {
    expect(DraftAdoptionRequestSchema.safeParse({ ...input, ...ref }).success).toBe(false);
    expect(LastAdoptionSchema.safeParse({ ...history, ...ref }).success).toBe(false);
  }
});
