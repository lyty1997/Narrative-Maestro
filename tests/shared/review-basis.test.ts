/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：验证作者意图与冻结审核基线的共享运行时合同。
 */

import { describe, expect, it } from "vitest";

import {
  AuthorIntentSchema,
  AutoReviewSummarySchema,
  ErrorParamsSchema,
  FrozenReviewBasisV1Schema,
  HookDesignSchema,
  RuleCreateRequestSchema,
  RulePatchRequestSchema,
  RuleResourceSchema
} from "@narrative-maestro/shared";

const RULE = "018f0000-0000-7000-8000-000000000a01";
const INTENT = "018f0000-0000-7000-8000-000000000a02";
const OTHER = "018f0000-0000-7000-8000-000000000a03";
const OUTLINE = "018f0000-0000-7000-8000-000000000a04";
const authorIntent = { id: INTENT, kind: "suspense", summary: "  埋下疑问  " };

describe("作者创作意图", () => {
  it.each([
    "suspense",
    "foreshadowing_setup",
    "foreshadowing_reinforce",
    "foreshadowing_payoff",
    "plot_adjustment",
    "character_change"
  ])("接受 %s 并规范化摘要", (kind) => {
    expect(AuthorIntentSchema.parse({ ...authorIntent, kind, related_outline_id: OUTLINE })).toEqual({
      id: INTENT,
      kind,
      summary: "埋下疑问",
      related_outline_id: OUTLINE
    });
  });

  it.each([
    { ...authorIntent, summary: "  " },
    { ...authorIntent, summary: `坏\u0000内容` },
    { ...authorIntent, summary: "长".repeat(501) },
    { ...authorIntent, kind: "other" },
    { ...authorIntent, extra: true },
    { ...authorIntent, id: "bad" },
    { ...authorIntent, related_outline_id: "bad" },
    { ...authorIntent, expected_payoff_chapter: 0 },
    { ...authorIntent, expected_payoff_chapter: 100_001 },
    { ...authorIntent, expected_payoff_chapter: 1.5 },
    { ...authorIntent, kind: "plot_adjustment", expected_payoff_chapter: 2 },
    { ...authorIntent, kind: "character_change", expected_payoff_chapter: 2 }
  ])("拒绝非法意图 %#", (input) => {
    expect(AuthorIntentSchema.safeParse(input).success).toBe(false);
  });

  it("只允许悬念和伏笔指定回收章节", () => {
    for (const kind of ["suspense", "foreshadowing_setup", "foreshadowing_reinforce", "foreshadowing_payoff"])
      expect(
        AuthorIntentSchema.safeParse({ ...authorIntent, kind, expected_payoff_chapter: 100_000 }).success
      ).toBe(true);
  });

  it("限制条数、按 UUID 大小写无关拒绝重复，并保留其它 JSON 自有字段", () => {
    const hook: unknown = JSON.parse(
      `{"__proto__":{"kept":true},"other":{"x":1},"author_intents":[${JSON.stringify(authorIntent)}]}`
    );
    const parsed = HookDesignSchema.parse(hook);
    expect(Object.hasOwn(parsed, "__proto__")).toBe(true);
    expect(parsed["__proto__"]).toEqual({ kept: true });
    expect(parsed.author_intents).toEqual([{ ...authorIntent, summary: "埋下疑问" }]);
    expect(
      HookDesignSchema.safeParse({
        author_intents: [authorIntent, { ...authorIntent, id: INTENT.toUpperCase() }]
      }).success
    ).toBe(false);
    const twenty = Array.from({ length: 20 }, (_, index) => ({
      ...authorIntent,
      id: `018f0000-0000-7000-8000-${index.toString(16).padStart(12, "0")}`
    }));
    expect(HookDesignSchema.safeParse({ author_intents: twenty }).success).toBe(true);
    expect(
      HookDesignSchema.safeParse({ author_intents: [...twenty, { ...authorIntent, id: OTHER }] }).success
    ).toBe(false);
    expect(HookDesignSchema.safeParse({ author_intents: null }).success).toBe(false);
  });

  it("Rule 创建与更新都使用同一受控意图校验", () => {
    const invalid = { author_intents: [{ ...authorIntent, kind: "other" }] };
    expect(
      RuleCreateRequestSchema.safeParse({ chapter_number: 1, detailed_outline: "", hook_design: invalid })
        .success
    ).toBe(false);
    expect(RulePatchRequestSchema.safeParse({ revision: 1, hook_design: invalid }).success).toBe(false);
  });

  it("Rule 资源拒绝损坏的作者意图，合法历史摘要则保持原文字节", () => {
    const resource = {
      id: RULE,
      project_id: OTHER,
      volume_id: OUTLINE,
      chapter_number: 1,
      detailed_outline: "细纲",
      writing_constraints: {},
      hook_design: { author_intents: [authorIntent] },
      revision: 1
    };
    expect(RuleResourceSchema.parse(resource).hook_design).toEqual(resource.hook_design);
    expect(
      RuleResourceSchema.safeParse({
        ...resource,
        hook_design: { author_intents: [{ ...authorIntent, kind: "unknown" }] }
      }).success
    ).toBe(false);
  });
});

describe("自动审核摘要", () => {
  const identity = { request_id: RULE, source: "writer_generated" };

  it.each([
    { status: "legacy_unresolved" },
    { ...identity, status: "queued" },
    { ...identity, status: "running", task_id: INTENT },
    { ...identity, status: "retrying", task_id: INTENT },
    { ...identity, status: "failed", task_id: INTENT, error_code: "system.unknown", params: {} }
  ])("接受受控状态 %#", (input) => {
    expect(AutoReviewSummarySchema.safeParse(input).success).toBe(true);
  });

  it.each([
    { ...identity, status: "legacy_unresolved" },
    { status: "legacy_unresolved", task_id: INTENT },
    { ...identity, status: "queued", task_id: INTENT },
    { ...identity, status: "running" },
    { ...identity, status: "retrying", task_id: INTENT, error_code: "system.unknown" },
    { ...identity, status: "failed", task_id: INTENT, error_code: "unknown", params: {} },
    { ...identity, status: "failed", task_id: INTENT, error_code: "system.unknown" },
    { ...identity, status: "failed", task_id: INTENT, error_code: "system.unknown", params: { bad: [] } },
    {
      ...identity,
      status: "failed",
      task_id: INTENT,
      error_code: "system.unknown",
      params: { bad: Infinity }
    },
    {
      ...identity,
      status: "failed",
      task_id: INTENT,
      error_code: "system.unknown",
      params: {},
      trace_id: OTHER
    },
    { ...identity, status: "complete" },
    { ...identity, status: "queued", source: "other" }
  ])("拒绝非法状态组合 %#", (input) => {
    expect(AutoReviewSummarySchema.safeParse(input).success).toBe(false);
  });

  it("错误参数保留特殊自有键，拒绝不安全 getter", () => {
    const params: unknown = JSON.parse('{"__proto__":"kept","attempt":1}');
    const parsed = ErrorParamsSchema.parse(params);
    expect(Object.hasOwn(parsed, "__proto__")).toBe(true);
    expect(parsed["__proto__"]).toBe("kept");
    const hostile = Object.defineProperty({}, "fail", {
      enumerable: true,
      get() {
        throw new Error("getter failed");
      }
    });
    expect(ErrorParamsSchema.safeParse(hostile).success).toBe(false);
  });
});

describe("冻结审核基线", () => {
  const basis = {
    v: 1,
    rule_id: RULE,
    rule_revision: 3,
    detailed_outline: "原细纲",
    writing_constraints: { style: "克制" },
    hook_design: { author_intents: [{ ...authorIntent, summary: "埋下疑问" }] },
    author_intent_ids: [INTENT]
  };

  it("冻结完整 Rule 及其按顺序一致的意图身份", () => {
    const parsed = FrozenReviewBasisV1Schema.parse(basis);
    basis.writing_constraints.style = "之后修改";
    expect(parsed.writing_constraints).toEqual({ style: "克制" });
    expect(parsed.author_intent_ids).toEqual([INTENT]);
  });

  it("历史已存摘要带首尾空白时，冻结快照不得静默修改原始内容", () => {
    const hook = { author_intents: [authorIntent] };
    const parsed = FrozenReviewBasisV1Schema.parse({ ...basis, hook_design: hook });
    expect(parsed.hook_design).toEqual(hook);
  });

  it.each([
    { author_intent_ids: [] },
    { author_intent_ids: [OTHER] },
    { author_intent_ids: [INTENT, INTENT] },
    { rule_revision: 0 },
    { detailed_outline: "坏\u0000内容" },
    { v: 2 },
    { extra: "不允许" }
  ])("拒绝缺失、额外或不一致的基线 %#", (override) => {
    expect(FrozenReviewBasisV1Schema.safeParse({ ...basis, ...override }).success).toBe(false);
  });

  it("无 author_intents 时必须显式冻结空身份列表", () => {
    expect(
      FrozenReviewBasisV1Schema.safeParse({ ...basis, hook_design: {}, author_intent_ids: [] }).success
    ).toBe(true);
    expect(
      FrozenReviewBasisV1Schema.safeParse({ ...basis, hook_design: {}, author_intent_ids: [INTENT] }).success
    ).toBe(false);
  });

  it.each([
    { author_intents: [{ ...authorIntent, kind: "unknown" }] },
    { author_intents: [{ ...authorIntent, summary: "  " }] },
    { author_intents: [authorIntent, { ...authorIntent, id: INTENT.toUpperCase() }] }
  ])("非法的冻结意图通过 safeParse 返回失败而不是抛异常 %#", (hook_design) => {
    expect(FrozenReviewBasisV1Schema.safeParse({ ...basis, hook_design }).success).toBe(false);
  });
});
