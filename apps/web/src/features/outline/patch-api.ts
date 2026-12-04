/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：封装大纲 revision PATCH，并校验成功响应的项目和节点身份。
 */

import {
  OutlineNodeResourceSchema,
  OutlinePatchRequestSchema,
  UuidSchema,
  type OutlineNodeResource,
  type OutlinePatchRequest
} from "@narrative-maestro/shared";
import { z } from "zod";

import { defineEndpoint, requestJson, type RequestContext } from "../../api/client.ts";

const CanonicalUuid = UuidSchema.refine((id) => id === id.toLowerCase());
const requestSchema = z.strictObject({
  project_id: CanonicalUuid,
  outline_id: CanonicalUuid,
  body: OutlinePatchRequestSchema
});

export const outlinePatchEndpoint = defineEndpoint({
  method: "PATCH",
  path: ({ outline_id }) => `/api/v1/outlines/${encodeURIComponent(outline_id)}`,
  requestSchema,
  body: ({ body }) => body,
  responseSchema: OutlineNodeResourceSchema,
  policy: { csrf: "required", idempotency: "forbidden", response: "json" }
});

export class OutlinePatchResponseError extends Error {
  override readonly name = "OutlinePatchResponseError";
}

export async function submitOutlinePatch(
  projectId: string,
  outlineId: string,
  body: OutlinePatchRequest,
  context: RequestContext,
  assertActive: () => void
): Promise<OutlineNodeResource> {
  const response = await requestJson(outlinePatchEndpoint, {
    input: { project_id: projectId, outline_id: outlineId, body },
    context,
    assertActive
  });
  if (response.data.project_id !== projectId || response.data.id !== outlineId) {
    throw new OutlinePatchResponseError("大纲更新响应的项目或节点身份不一致");
  }
  return response.data;
}
