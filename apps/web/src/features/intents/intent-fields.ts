/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：用共享意图约束检查表单，从当前规则保留未调整的历史原文和钩子。
 */

import {
  AuthorIntentListSchema,
  createUuidV7,
  stringifyJsonData,
  type AuthorIntent,
  type AuthorIntentKind,
  type OutlineTreeResponse,
  type RuleResource
} from "@narrative-maestro/shared";
import { findOutlineTreeNode } from "../outline/tree-refresh.ts";
import { rulePatchBodyFromForm, rulePatchFormFromRule, type RulePatchForm } from "../rules/patch-draft.ts";

export const intentLabels: Record<AuthorIntentKind, string> = {
  suspense: "悬念",
  foreshadowing_setup: "伏笔埋设",
  foreshadowing_reinforce: "伏笔强化",
  foreshadowing_payoff: "伏笔回收",
  plot_adjustment: "情节调整",
  character_change: "角色变化"
};

export type IntentInput = Readonly<Omit<AuthorIntent, "expected_payoff_chapter"> & { payoff: string }>;

export function allowsPayoff(kind: AuthorIntentKind): boolean {
  return kind !== "plot_adjustment" && kind !== "character_change";
}

export function newIntent(): IntentInput {
  return { id: createUuidV7(), kind: "suspense", summary: "", payoff: "" };
}

// 校验可保存性，但不能拿 trim 后的结果初始化字段。修改邻项也要保留原空白。
function verified(value: unknown): value is AuthorIntent[] {
  return AuthorIntentListSchema.safeParse(value).success;
}

export function intentFields(rule: Readonly<RuleResource>): readonly IntentInput[] {
  const raw = rule.hook_design["author_intents"];
  if (raw === undefined) return [];
  if (!verified(raw)) throw new Error("无法读取本章创作意图。");
  return raw.map(({ expected_payoff_chapter, ...intent }) => ({
    ...intent,
    payoff: expected_payoff_chapter?.toString() ?? ""
  }));
}

export function linksAvailable(
  projectId: string,
  tree: OutlineTreeResponse | undefined,
  intents: readonly Pick<AuthorIntent, "related_outline_id">[]
): boolean {
  return intents.every(({ related_outline_id: id }) => {
    if (id === undefined) return true;
    return (
      tree?.project_id === projectId && findOutlineTreeNode(tree, id)?.project_id.toLowerCase() === projectId
    );
  });
}

export type IntentValidation =
  | { readonly valid: false; readonly message: string }
  | { readonly valid: true; readonly form: RulePatchForm; readonly removed: number };

export function validateIntents(
  rule: Readonly<RuleResource>,
  rows: readonly IntentInput[],
  tree: OutlineTreeResponse | undefined
): IntentValidation {
  const entries = rows.map(({ payoff, ...data }) => ({
    ...data,
    ...(payoff === ""
      ? {}
      : { expected_payoff_chapter: /^[0-9]+(?![\s\S])/u.test(payoff) ? Number(payoff) : NaN })
  }));
  const parsed = AuthorIntentListSchema.safeParse(entries);
  if (!parsed.success) {
    const [index, field] = parsed.error.issues[0]?.path ?? [];
    const prefix = typeof index === "number" ? `第 ${index + 1} 条` : "";
    const detail =
      field === "summary"
        ? "简述需填写 1 至 500 个字符，不能含无效字符。"
        : field === "expected_payoff_chapter"
          ? "预计回收章节应为 1 至 100000 的整数，仅限悬念或伏笔。"
          : "意图类型、关联或标识无效。最多 20 条，标识不能重复。";
    return { valid: false, message: prefix + detail };
  }
  if (!linksAvailable(rule.project_id, tree, parsed.data))
    return { valid: false, message: "关联的大纲不在本项目当前大纲中。请重新读取或调整关联。" };
  try {
    const original = rulePatchFormFromRule(rule);
    const form = {
      ...original,
      hook_design: stringifyJsonData({ ...rule.hook_design, author_intents: entries })
    };
    // 与规则页及对账保持相同的完整对象与 16 KiB 上限。实际 PATCH 交回原控制器。
    rulePatchBodyFromForm(rule, original, form);
    const kept = new Set(entries.map(({ id }) => id.toLowerCase()));
    const removed = intentFields(rule).filter(({ id }) => !kept.has(id.toLowerCase())).length;
    return { valid: true, form, removed };
  } catch {
    return { valid: false, message: "完整的钩子设计不符合规则字段约束。请核对内容和 16 KiB 上限。" };
  }
}
