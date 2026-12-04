/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：从实际使用的 Rule 构造可审计的完整审核基线。
 */

import { AuthorIntentListSchema, FrozenReviewBasisV1Schema } from "@narrative-maestro/shared";
import type { FrozenReviewBasisV1 } from "@narrative-maestro/shared";

import type { RuleRecord } from "../domain/records.ts";

export function freezeReviewBasis(rule: Readonly<RuleRecord>): FrozenReviewBasisV1 {
  const intents = AuthorIntentListSchema.parse(rule.hookDesign["author_intents"] ?? []);
  return FrozenReviewBasisV1Schema.parse({
    v: 1,
    rule_id: rule.id,
    rule_revision: rule.revision,
    detailed_outline: rule.detailedOutline,
    writing_constraints: rule.writingConstraints,
    hook_design: rule.hookDesign,
    author_intent_ids: intents.map((intent) => intent.id)
  });
}
