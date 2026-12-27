/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：定义规则 API 路由、输入校验与响应映射。
 */

/** Rule 顶层路由：按 rule_id 做 revision 乐观锁更新。创建和列表是项目子资源，见 projects.ts。 */
import { Hono } from "hono";

import type { PatchRuleCommand, RuleService } from "@narrative-maestro/core";
import { RulePatchRequestSchema } from "@narrative-maestro/shared";

import { parseJsonBody } from "../lib/parse.ts";
import { ok } from "../lib/response.ts";
import { requireUuidParam } from "../lib/route-helpers.ts";
import { ruleRecordToResource } from "../lib/wire/rule-mapper.ts";
import type { AppEnv } from "../types.ts";

export interface RuleRouteDeps {
  readonly ruleService: RuleService;
}

export function createRuleRoutes(deps: Readonly<RuleRouteDeps>): Hono<AppEnv> {
  const routes = new Hono<AppEnv>();

  routes.patch("/:ruleId", async (c) => {
    const ctx = c.get("tenantContext");
    const requestContext = c.get("requestContext");
    const ruleId = requireUuidParam(c, "ruleId", "rule.not_found", "rule_id");
    const body = await parseJsonBody(c, RulePatchRequestSchema);
    const command: PatchRuleCommand = {
      ruleId,
      ...(body.chapter_id !== undefined ? { chapterId: body.chapter_id.toLowerCase() } : {}),
      revision: body.revision,
      ...(body.detailed_outline !== undefined ? { detailedOutline: body.detailed_outline } : {}),
      ...(body.writing_constraints !== undefined ? { writingConstraints: body.writing_constraints } : {}),
      ...(body.hook_design !== undefined ? { hookDesign: body.hook_design } : {})
    };
    const updated = await deps.ruleService.patchRule(ctx, requestContext, command);
    return ok(c, ruleRecordToResource(updated));
  });

  return routes;
}
