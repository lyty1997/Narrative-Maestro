/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：生成 Rule 编辑草稿与按字段完整替换的 revision PATCH。
 */
import {
  AuthorIntentListSchema,
  type AuthorIntent,
  RulePatchRequestSchema,
  RuleResourceSchema,
  normalizeHookDesignForPatch,
  stringifyJsonData,
  type RulePatchRequest,
  type RuleResource
} from "@narrative-maestro/shared";

import { equalOperationJson, freezeOperationJson, parseFormJsonObject } from "../../api/operation-utils.ts";

export interface RulePatchForm {
  readonly detailed_outline: string;
  readonly writing_constraints: string;
  readonly hook_design: string;
}

export class RulePatchInputError extends Error {
  override readonly name = "RulePatchInputError";
}

// 只验证结构。展示、复制与编辑都需要保留原文，包括校验器会去掉的前后空白。
export function isAuthorIntentList(value: unknown): value is AuthorIntent[] {
  return AuthorIntentListSchema.safeParse(value).success;
}

export function snapshotRule(value: unknown): RuleResource {
  const copy: unknown = JSON.parse(stringifyJsonData(value));
  const rule = RuleResourceSchema.parse(copy);
  freezeOperationJson(rule);
  return rule;
}

export function rulePatchFormFromRule(rule: Readonly<RuleResource>): RulePatchForm {
  return Object.freeze({
    detailed_outline: rule.detailed_outline,
    writing_constraints: stringifyJsonData(rule.writing_constraints),
    hook_design: stringifyJsonData(rule.hook_design)
  });
}

export function rulePatchBodyFromForm(
  rule: Readonly<RuleResource>,
  original: Readonly<RulePatchForm>,
  form: Readonly<RulePatchForm>
): RulePatchRequest {
  let hook: Record<string, unknown> | undefined;
  if (form.hook_design !== original.hook_design) {
    hook = parseFormJsonObject(form.hook_design, "结尾安排", RulePatchInputError);
    // 仅补回未编辑的作者意图，显式列表（包括 []）优先。完整目标仍须通过大小和内容校验。
    if (!Object.hasOwn(hook, "author_intents") && Object.hasOwn(rule.hook_design, "author_intents"))
      hook["author_intents"] = rule.hook_design["author_intents"];
  }
  const parsed = RulePatchRequestSchema.safeParse({
    revision: rule.revision,
    ...(form.detailed_outline === original.detailed_outline
      ? {}
      : { detailed_outline: form.detailed_outline }),
    ...(form.writing_constraints === original.writing_constraints
      ? {}
      : {
          writing_constraints: parseFormJsonObject(form.writing_constraints, "写作要求", RulePatchInputError)
        }),
    ...(hook === undefined ? {} : { hook_design: hook })
  });
  if (!parsed.success) throw new RulePatchInputError("请检查本章细纲、结尾安排和创作意图。");
  const candidate = parsed.data;
  const hookDesign =
    candidate.hook_design === undefined
      ? undefined
      : normalizeHookDesignForPatch(rule.hook_design, candidate.hook_design);
  const body: RulePatchRequest = {
    revision: rule.revision,
    ...(candidate.detailed_outline === undefined || candidate.detailed_outline === rule.detailed_outline
      ? {}
      : { detailed_outline: candidate.detailed_outline }),
    ...(candidate.writing_constraints === undefined ||
    equalOperationJson(candidate.writing_constraints, rule.writing_constraints)
      ? {}
      : { writing_constraints: candidate.writing_constraints }),
    ...(hookDesign === undefined || equalOperationJson(hookDesign, rule.hook_design)
      ? {}
      : { hook_design: hookDesign })
  };
  freezeOperationJson(body);
  return body;
}
