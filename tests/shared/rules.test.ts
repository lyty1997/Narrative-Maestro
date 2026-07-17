/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：验证规则的共享 schema、序列化与输入边界。
 */

/** Rules wire schema：守住 JSONB 字节、深度、循环结构与 JSON 值边界。 */
import { describe, expect, it } from "vitest";

import { RuleCreateRequestSchema, RulePatchRequestSchema } from "@narrative-maestro/shared";

function nestedObject(depth: number): Record<string, unknown> {
  let value: Record<string, unknown> = { leaf: true };
  for (let level = 1; level < depth; level += 1) value = { nested: value };
  return value;
}

function textObjectWithJsonBytes(bytes: number): { text: string } {
  const emptyObjectBytes = new TextEncoder().encode(JSON.stringify({ text: "" })).byteLength;
  return { text: "a".repeat(bytes - emptyObjectBytes) };
}

describe("Rules JSONB wire 边界", () => {
  it("允许最多 20 层，并拒绝第 21 层", () => {
    const base = { chapter_number: 1, detailed_outline: "" };
    expect(
      RuleCreateRequestSchema.safeParse({ ...base, writing_constraints: nestedObject(20) }).success
    ).toBe(true);
    expect(
      RuleCreateRequestSchema.safeParse({ ...base, writing_constraints: nestedObject(21) }).success
    ).toBe(false);
  });

  it("按 UTF-8 字节精确允许上限，并拒绝 writing_constraints/hook_design 的上限 +1", () => {
    const base = { chapter_number: 1, detailed_outline: "" };
    const writingAtLimit = textObjectWithJsonBytes(32 * 1024);
    const writingOverLimit = { text: `${writingAtLimit.text}a` };
    const hookAtLimit = textObjectWithJsonBytes(16 * 1024);
    const hookOverLimit = { text: `${hookAtLimit.text}a` };

    expect(new TextEncoder().encode(JSON.stringify(writingAtLimit))).toHaveLength(32 * 1024);
    expect(new TextEncoder().encode(JSON.stringify(hookAtLimit))).toHaveLength(16 * 1024);
    expect(
      RuleCreateRequestSchema.safeParse({
        ...base,
        writing_constraints: writingAtLimit
      }).success
    ).toBe(true);
    expect(
      RuleCreateRequestSchema.safeParse({
        ...base,
        writing_constraints: writingOverLimit
      }).success
    ).toBe(false);
    expect(
      RulePatchRequestSchema.safeParse({
        revision: 1,
        hook_design: hookAtLimit
      }).success
    ).toBe(true);
    expect(
      RulePatchRequestSchema.safeParse({
        revision: 1,
        hook_design: hookOverLimit
      }).success
    ).toBe(false);
  });

  it("拒绝循环引用和非 JSON 值", () => {
    const cyclic: Record<string, unknown> = {};
    cyclic["self"] = cyclic;
    expect(
      RuleCreateRequestSchema.safeParse({
        chapter_number: 1,
        detailed_outline: "",
        writing_constraints: cyclic
      }).success
    ).toBe(false);
    expect(
      RulePatchRequestSchema.safeParse({ revision: 1, hook_design: { invalid: undefined } }).success
    ).toBe(false);
  });

  it("接受 JSON/JSONB 可表示的 -0", () => {
    expect(
      RulePatchRequestSchema.safeParse({
        revision: 1,
        writing_constraints: { weight: -0 }
      }).success
    ).toBe(true);
  });
});
