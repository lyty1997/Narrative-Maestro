/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：核验六类意图、条件字段、原始钩子及规则读回的身份。
 */

import { describe, expect, it, vi } from "vitest";
import {
  AuthorIntentKindSchema,
  RulePatchRequestSchema,
  createUuidV7,
  type OutlineTreeResponse
} from "@narrative-maestro/shared";
import { createAppQueryClient } from "../../apps/web/src/api/query-policy.ts";
import { createRuleSelectionSession } from "../../apps/web/src/features/rules/selection-session.ts";
import {
  rulePatchBodyFromForm,
  rulePatchFormFromRule
} from "../../apps/web/src/features/rules/patch-draft.ts";
import {
  allowsPayoff,
  intentFields,
  intentLabels,
  linksAvailable,
  newIntent,
  validateIntents
} from "../../apps/web/src/features/intents/intent-fields.ts";
import { PROJECT, OTHER, EVENT, writerRule } from "../helpers/writer-fixture.ts";

const initial = {
  id: EVENT,
  kind: "suspense",
  summary: "  从未点燃的灯 \r\n",
  expected_payoff_chapter: 42
} as const;
const rule = writerRule({
  hook_design: { author_intents: [initial], thread: { id: 11 }, ["__proto__"]: { keep: true } }
});
const item = { ...newIntent(), summary: "  窗中有灯  " };
const tree: OutlineTreeResponse = {
  project_id: PROJECT,
  nodes: [
    {
      id: OTHER,
      project_id: PROJECT,
      parent_id: null,
      order_index: 1,
      node_type: "chapter",
      title: "灯下",
      body: "",
      metadata: {},
      revision: 1,
      children: []
    }
  ]
};

describe("#188 表单转为完整钩子值", () => {
  it.each(AuthorIntentKindSchema.options)("%s 保留其他钩子键与历史原文，新简述交共享规则规范化", (kind) => {
    expect(intentLabels[kind]).toBeTruthy();
    const next = { ...item, kind, related_outline_id: OTHER, payoff: allowsPayoff(kind) ? "100000" : "" };
    const form = validateIntents(rule, [...intentFields(rule), next], tree);
    if (!form.valid) throw Error(form.message);
    expect(form.removed).toBe(0);
    const body = rulePatchBodyFromForm(rule, rulePatchFormFromRule(rule), form.form);
    expect(RulePatchRequestSchema.parse(body)).toEqual({
      revision: 7,
      hook_design: {
        ...rule.hook_design,
        author_intents: [
          initial,
          {
            id: item.id,
            kind,
            summary: "窗中有灯",
            related_outline_id: OTHER,
            ...(allowsPayoff(kind) ? { expected_payoff_chapter: 100000 } : {})
          }
        ]
      }
    });
    expect(initial.summary).toBe("  从未点燃的灯 \r\n");
  });
  it.each(["plot_adjustment", "character_change"] as const)("%s 不能指定回收章节", (kind) => {
    expect(allowsPayoff(kind)).toBe(false);
    expect(validateIntents(rule, [{ ...item, kind, payoff: "1" }], tree)).toMatchObject({ valid: false });
  });
  it.each(["0", "-1", "1e3", "1.5", "100001", "99999999999999999", " 2", "4\n", "∞", "a"])(
    "非法回收章 %j 不丢弃输入也不生成命令",
    (payoff) => {
      expect(validateIntents(rule, [{ ...item, payoff }], tree)).toMatchObject({ valid: false });
    }
  );
  it.each(["", "  ", "a\0b", "\ud800", "云".repeat(501)])(
    "简述拒绝空白、无法入库或越界的输入 %#",
    (summary) => {
      expect(validateIntents(rule, [{ ...item, summary }], tree)).toMatchObject({ valid: false });
    }
  );
  it("仅可关联当前项目已核实的节点，不能以另一个项目的合法节点代替", () => {
    const linked = [{ ...item, related_outline_id: OTHER }];
    for (const candidate of [
      undefined,
      { ...tree, nodes: [] },
      { ...tree, project_id: OTHER },
      { ...tree, nodes: tree.nodes.map((v) => ({ ...v, project_id: OTHER })) }
    ]) {
      expect(linksAvailable(PROJECT, candidate, linked)).toBe(false);
      expect(validateIntents(rule, linked, candidate)).toMatchObject({ valid: false });
    }
    expect(linksAvailable(PROJECT, tree, linked)).toBe(true);
    expect(validateIntents(rule, linked, tree)).toMatchObject({ valid: true, removed: 1 });
  });
  it("校验大小写重复 ID、严格枚举、条数与完整字节上限", () => {
    const many = Array.from({ length: 20 }, () => ({ ...item, id: createUuidV7() }));
    expect(validateIntents(rule, many, undefined)).toMatchObject({ valid: true, removed: 1 });
    const invalid = { ...item };
    Reflect.set(invalid, "kind", "unlisted");
    for (const rows of [
      [invalid],
      [{ ...item, alien: true }],
      [item, { ...item, id: item.id.toUpperCase() }],
      [...many, item],
      many.map((v) => ({ ...v, summary: "灯".repeat(500) }))
    ]) {
      expect(validateIntents(rule, rows, tree)).toMatchObject({ valid: false });
    }
    expect(validateIntents(rule, [{ ...item, summary: "水".repeat(500), payoff: "1" }], tree)).toMatchObject({
      valid: true
    });
  });
  it("同一 ID 实际修改后按共享规则规范化，移除最后一条明确发空数组", () => {
    for (const rows of [[], intentFields(rule).map((v) => ({ ...v, payoff: "43" }))]) {
      const result = validateIntents(rule, rows, tree);
      if (!result.valid) throw Error(result.message);
      const target = rulePatchBodyFromForm(rule, rulePatchFormFromRule(rule), result.form);
      expect(target.hook_design?.["author_intents"]).toEqual(
        rows.length ? [{ ...initial, summary: "从未点燃的灯", expected_payoff_chapter: 43 }] : []
      );
      expect(result.removed).toBe(rows.length ? 0 : 1);
    }
  });
});

describe("#188 规则回执与列表读取对照", () => {
  it.each(["身份", "文本"] as const)(
    "PATCH 成功但重读同版意图%s 不同，不能解除冻结或替换输入",
    async (kind) => {
      const client = createAppQueryClient("server");
      let current = rule;
      const validated = validateIntents(rule, [item], tree);
      if (!validated.valid) throw Error(validated.message);
      const execute = vi.fn(() =>
        Promise.resolve(
          writerRule({
            revision: 8,
            hook_design: {
              ...rule.hook_design,
              author_intents: [{ id: item.id, kind: item.kind, summary: item.summary.trim() }]
            }
          })
        )
      );
      const session = createRuleSelectionSession(rule, client, () => current, {
        execute,
        refresh: () => {
          current = writerRule({
            revision: 8,
            hook_design: {
              ...rule.hook_design,
              author_intents: [
                {
                  id: kind === "身份" ? OTHER : item.id,
                  kind: item.kind,
                  summary: kind === "文本" ? "不同" : item.summary.trim()
                }
              ]
            }
          });
          return Promise.resolve();
        }
      });
      try {
        const prior = session.getSnapshot().patchController;
        prior.setForm(validated.form);
        await prior.submit();
        const state = session.getSnapshot();
        expect(state.patch.kind).toBe("succeeded");
        expect(state.error).not.toBeNull();
        expect(state.patchBlocked).toBe(true);
        expect(session.isClean()).toBe(false);
        if (state.patch.kind === "succeeded") current = state.patch.rule;
        session.sync(true);
        expect(session.getSnapshot().error).toBeNull();
        expect(session.isClean()).toBe(true);
        expect(execute).toHaveBeenCalledOnce();
      } finally {
        session.dispose();
        client.clear();
      }
    }
  );
});
