/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：负责规则领域对象到 API wire DTO 的稳定映射。
 */

/** Rule domain→wire 映射：内部 camelCase 记录转为稳定的 snake_case RuleResource。 */
import { RuleResourceSchema } from "@narrative-maestro/shared";
import type { RuleResource } from "@narrative-maestro/shared";

import type { RuleRecord } from "@narrative-maestro/core";

export function ruleRecordToResource(rule: Readonly<RuleRecord>): RuleResource {
  return RuleResourceSchema.parse({
    id: rule.id,
    project_id: rule.projectId,
    volume_id: rule.volumeId,
    chapter_number: rule.chapterNumber,
    detailed_outline: rule.detailedOutline,
    writing_constraints: rule.writingConstraints,
    hook_design: rule.hookDesign,
    revision: rule.revision
  });
}
