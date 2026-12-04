/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：提交携带稳定身份的大纲叶子软删除命令并绑定响应身份。
 */

import {
  OutlineDeleteRequestSchema,
  OutlineDeleteResponseSchema,
  UuidSchema,
  type OutlineDeleteRequest,
  type OutlineDeleteResponse
} from "@narrative-maestro/shared";
import { z } from "zod";

import { defineEndpoint, requestJson, type OperationIdentity } from "../../api/client.ts";

const CanonicalUuid = UuidSchema.refine((id) => id === id.toLowerCase());
const requestSchema = z.strictObject({
  project_id: CanonicalUuid,
  outline_id: CanonicalUuid,
  body: OutlineDeleteRequestSchema
});

export const outlineDeleteEndpoint = defineEndpoint({
  method: "POST",
  path: ({ outline_id }) => `/api/v1/outlines/${encodeURIComponent(outline_id)}/delete`,
  requestSchema,
  body: ({ body }) => body,
  responseSchema: OutlineDeleteResponseSchema,
  policy: { csrf: "required", idempotency: "required", response: "json" }
});

export class OutlineDeleteResponseError extends Error {
  override readonly name = "OutlineDeleteResponseError";
}

export async function submitOutlineDelete(
  projectId: string,
  outlineId: string,
  body: OutlineDeleteRequest,
  identity: OperationIdentity,
  assertActive: () => void
): Promise<OutlineDeleteResponse> {
  if (!identity.idempotencyKey.startsWith("outline.delete:")) {
    throw new TypeError("大纲删除必须使用 outline.delete 操作身份");
  }
  const response = await requestJson(outlineDeleteEndpoint, {
    input: { project_id: projectId, outline_id: outlineId, body },
    context: identity,
    assertActive
  });
  if (response.data.outline_id !== outlineId || response.data.revision !== body.revision + 1) {
    throw new OutlineDeleteResponseError("大纲删除响应与请求节点或修订不一致");
  }
  return response.data;
}
