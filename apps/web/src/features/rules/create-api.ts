/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：封装 Rule 幂等创建，并验证响应与项目、章节和显式卷一致。
 */
import {
  RuleCreateRequestSchema,
  RuleResourceSchema,
  UuidSchema,
  type RuleCreateRequest,
  type RuleResource
} from "@narrative-maestro/shared";
import { z } from "zod";

import { defineEndpoint, requestJson, type OperationIdentity } from "../../api/client.ts";
import { equalOperationJson, freezeOperationJson } from "../../api/operation-utils.ts";

const RuleCreateEndpointRequestSchema = z.strictObject({
  project_id: UuidSchema.refine((id) => id === id.toLowerCase()),
  body: RuleCreateRequestSchema
});

export const ruleCreateEndpoint = defineEndpoint({
  method: "POST",
  path: ({ project_id }) => `/api/v1/projects/${encodeURIComponent(project_id)}/rules`,
  requestSchema: RuleCreateEndpointRequestSchema,
  body: ({ body }) => body,
  responseSchema: RuleResourceSchema,
  policy: { csrf: "required", idempotency: "required", response: "json" }
});

export class RuleCreateResponseError extends Error {
  override readonly name = "RuleCreateResponseError";
}

export function validateRuleCreateResponse(
  value: unknown,
  projectId: string,
  body: Readonly<RuleCreateRequest>
): RuleResource {
  // 与命令比较前先独立复制响应，防止共享对象在成功后被其他调用者修改。
  const parsed = RuleResourceSchema.parse(structuredClone(value));
  if (
    parsed.project_id.toLowerCase() !== projectId.toLowerCase() ||
    parsed.chapter_number !== body.chapter_number ||
    (body.volume_id != null && parsed.volume_id.toLowerCase() !== body.volume_id.toLowerCase()) ||
    parsed.revision !== 1 ||
    parsed.detailed_outline !== body.detailed_outline ||
    !equalOperationJson(parsed.writing_constraints, body.writing_constraints) ||
    !equalOperationJson(parsed.hook_design, body.hook_design)
  )
    throw new RuleCreateResponseError("Rule 创建响应与冻结操作不一致");
  freezeOperationJson(parsed);
  return parsed;
}

export async function submitRuleCreate(
  projectId: string,
  body: RuleCreateRequest,
  identity: OperationIdentity,
  assertActive: () => void
): Promise<RuleResource> {
  if (!identity.idempotencyKey.startsWith("rule.create:"))
    throw new TypeError("Rule 创建必须使用对应操作身份");
  // 请求与响应校验始终使用发起时的独立快照。
  const snapshot = RuleCreateRequestSchema.parse(body);
  const response = await requestJson(ruleCreateEndpoint, {
    input: { project_id: projectId, body: snapshot },
    context: identity,
    assertActive
  });
  return validateRuleCreateResponse(response.data, projectId, snapshot);
}
