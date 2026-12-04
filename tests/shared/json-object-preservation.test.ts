/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：验证 Project 和 Rule JSON 对象特殊键的完整性与入站限制。
 */

import { describe, expect, it } from "vitest";

import {
  ProjectPatchRequestSchema,
  ProjectResourceSchema,
  RuleCreateRequestSchema,
  RulePatchRequestSchema,
  RuleResourceSchema
} from "@narrative-maestro/shared";

const ID = "00000000-0000-7000-8000-000000000100";
const SPECIAL_JSON =
  '{"__proto__":{"sentinel":"保留"},"constructor":{"prototype":{"x":1}},"nested":[{"__proto__":2}]}';

function specialObject(): unknown {
  return JSON.parse(SPECIAL_JSON) as unknown;
}

function expectPreserved(value: unknown): void {
  expect(JSON.stringify(value)).toBe(SPECIAL_JSON);
  if (typeof value !== "object" || value === null) throw new Error("应保留 JSON 对象");
  expect(Object.hasOwn(value, "__proto__")).toBe(true);
  expect(Reflect.getPrototypeOf(value)).toBe(Object.prototype);
  expect(Object.prototype).not.toHaveProperty("sentinel");
}

describe("Project / Rule JSON 对象特殊键", () => {
  it("Project PATCH 的两个配置字段无损保留自有键", () => {
    const parsed = ProjectPatchRequestSchema.parse({
      model_preferences: specialObject(),
      style_config: specialObject()
    });
    expectPreserved(parsed.model_preferences);
    expectPreserved(parsed.style_config);
  });

  it("Rule create 和 PATCH 的两个 JSON 字段无损保留自有键", () => {
    const created = RuleCreateRequestSchema.parse({
      chapter_number: 1,
      detailed_outline: "",
      writing_constraints: specialObject(),
      hook_design: specialObject()
    });
    const patched = RulePatchRequestSchema.parse({
      revision: 1,
      writing_constraints: specialObject(),
      hook_design: specialObject()
    });
    for (const object of [
      created.writing_constraints,
      created.hook_design,
      patched.writing_constraints,
      patched.hook_design
    ]) {
      expectPreserved(object);
    }
  });

  it("Project 和 Rule 资源出站时保留配置对象特殊键", () => {
    const project = ProjectResourceSchema.parse({
      id: ID,
      title: "项目",
      template_id: "xuanhuan",
      status: "INSPIRATION",
      guidance_level: "balanced",
      auto_advance: false,
      git_repo_ready: true,
      model_preferences: specialObject(),
      style_config: specialObject(),
      monthly_cost_limit_microunits: 1,
      currency: "CNY",
      created_at: "2026-12-03T00:00:00.000Z",
      updated_at: "2026-12-03T00:00:00.000Z"
    });
    const rule = RuleResourceSchema.parse({
      id: ID,
      project_id: ID,
      volume_id: ID,
      chapter_number: 1,
      detailed_outline: "",
      writing_constraints: specialObject(),
      hook_design: specialObject(),
      revision: 1
    });
    for (const object of [
      project.model_preferences,
      project.style_config,
      rule.writing_constraints,
      rule.hook_design
    ]) {
      expectPreserved(object);
    }
  });

  it("特殊键的值仍参与 NUL、大小和深度检查", () => {
    const nul = { ["__proto__"]: { value: "坏\u0000值" } };
    const nulKey = { ["__proto__"]: { ["坏\u0000键"]: true } };
    const oversized = { ["__proto__"]: "a".repeat(16 * 1024) };
    let deep: Record<string, unknown> = { leaf: true };
    for (let i = 0; i < 20; i += 1) deep = { child: deep };

    expect(ProjectPatchRequestSchema.safeParse({ model_preferences: nul }).success).toBe(false);
    expect(
      RuleCreateRequestSchema.safeParse({ chapter_number: 1, detailed_outline: "", hook_design: nulKey })
        .success
    ).toBe(false);
    expect(ProjectPatchRequestSchema.safeParse({ style_config: oversized }).success).toBe(false);
    expect(
      RulePatchRequestSchema.safeParse({ revision: 1, hook_design: { ["__proto__"]: deep } }).success
    ).toBe(false);
  });

  it("校验并冻结实际序列化快照，不被 getter 或后续修改绕过", () => {
    let reads = 0;
    const changing = {
      nested: {
        get value(): string {
          reads += 1;
          return reads === 1 ? "安全" : "坏\u0000值";
        }
      }
    };
    expect(ProjectPatchRequestSchema.safeParse({ model_preferences: changing }).success).toBe(false);

    const input = { nested: { value: "原值" } };
    const parsed = ProjectPatchRequestSchema.parse({ model_preferences: input });
    input.nested.value = "后续修改";
    expect(parsed.model_preferences).toEqual({ nested: { value: "原值" } });
  });

  it("出站对象保留原有顶层快照语义，修改结果不改动输入", () => {
    const source = { ["__proto__"]: { sentinel: 1 }, tone: "原值" };
    const resource = RuleResourceSchema.parse({
      id: ID,
      project_id: ID,
      volume_id: ID,
      chapter_number: 1,
      detailed_outline: "",
      writing_constraints: source,
      hook_design: {},
      revision: 1
    });
    resource.writing_constraints["tone"] = "修改";
    expect(source.tone).toBe("原值");
    expect(Object.hasOwn(resource.writing_constraints, "__proto__")).toBe(true);
  });
});
