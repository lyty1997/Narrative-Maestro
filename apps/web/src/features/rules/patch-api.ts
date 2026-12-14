/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：封装不使用幂等 key 的 Rule revision PATCH。
 */
import {
  RulePatchRequestSchema,
  RuleResourceSchema,
  UuidSchema,
  type RulePatchRequest,
  type RuleResource
} from "@narrative-maestro/shared";
import { z } from "zod";
import { defineEndpoint, requestJson, type RequestContext, type RequestGuard } from "../../api/client.ts";

const CanonicalUuid = UuidSchema.refine((id) => id === id.toLowerCase());
const requestSchema = z.strictObject({
  project_id: CanonicalUuid,
  rule_id: CanonicalUuid,
  body: RulePatchRequestSchema
});
export const rulePatchEndpoint = defineEndpoint({
  method: "PATCH",
  path: ({ rule_id }) => `/api/v1/rules/${encodeURIComponent(rule_id)}`,
  requestSchema,
  body: ({ body }) => body,
  responseSchema: RuleResourceSchema,
  policy: { csrf: "required", idempotency: "forbidden", response: "json" }
});
export class RulePatchResponseError extends Error {
  override readonly name = "RulePatchResponseError";
}
export async function submitRulePatch(
  projectId: string,
  ruleId: string,
  body: RulePatchRequest,
  context: RequestContext,
  assertActive: RequestGuard
): Promise<RuleResource> {
  const response = await requestJson(rulePatchEndpoint, {
    input: { project_id: projectId, rule_id: ruleId, body },
    context,
    assertActive
  });
  if (response.data.project_id.toLowerCase() !== projectId || response.data.id.toLowerCase() !== ruleId)
    throw new RulePatchResponseError("Rule PATCH 响应身份不一致");
  return response.data;
}
