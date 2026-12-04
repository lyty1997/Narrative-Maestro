/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：封装大纲幂等创建请求，并将成功响应绑定到本次项目和父节点。
 */

import {
  OutlineCreateRequestSchema,
  OutlineNodeResourceSchema,
  UuidSchema,
  type OutlineNodeResource,
  type ParsedOutlineCreateRequest
} from "@narrative-maestro/shared";
import { z } from "zod";

import { defineEndpoint, requestJson, type OperationIdentity } from "../../api/client.ts";

const requestSchema = z.strictObject({
  project_id: UuidSchema.refine((id) => id === id.toLowerCase()),
  body: OutlineCreateRequestSchema
});

export const outlineCreateEndpoint = defineEndpoint({
  method: "POST",
  path: ({ project_id }) => `/api/v1/projects/${encodeURIComponent(project_id)}/outlines`,
  requestSchema,
  body: ({ body }) => body,
  responseSchema: OutlineNodeResourceSchema,
  policy: { csrf: "required", idempotency: "required", response: "json" }
});

export class OutlineCreateResponseError extends Error {
  override readonly name = "OutlineCreateResponseError";
}

export async function submitOutlineCreate(
  projectId: string,
  body: ParsedOutlineCreateRequest,
  identity: OperationIdentity,
  assertActive: () => void
): Promise<OutlineNodeResource> {
  if (!identity.idempotencyKey.startsWith("outline.create:")) {
    throw new TypeError("大纲创建必须使用 outline.create 操作身份");
  }
  const response = await requestJson(outlineCreateEndpoint, {
    input: { project_id: projectId, body },
    context: identity,
    assertActive
  });
  const actualParent = response.data.parent_id?.toLowerCase() ?? null;
  if (response.data.project_id !== projectId || actualParent !== (body.parent_id?.toLowerCase() ?? null)) {
    throw new OutlineCreateResponseError("创建响应与请求项目或父节点不一致");
  }
  return response.data;
}
