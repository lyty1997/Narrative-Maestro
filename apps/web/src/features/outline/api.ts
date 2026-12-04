/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：定义大纲权威树的 typed GET，并校验响应与请求项目的身份一致。
 */

import { OutlineTreeResponseSchema, UuidSchema, type OutlineTreeResponse } from "@narrative-maestro/shared";
import { z } from "zod";

import { defineEndpoint, requestJson } from "../../api/client.ts";
import type { OutlineTreeRequest, QueryOperationContext } from "../../api/query-options.ts";

const OutlineTreeRequestSchema = z
  .object({
    project_id: UuidSchema.refine((id) => id === id.toLowerCase(), {
      message: "project_id 必须是 lowercase canonical UUID"
    })
  })
  .strict();

export const outlineTreeEndpoint = defineEndpoint({
  method: "GET",
  path: (request) => `/api/v1/projects/${encodeURIComponent(request.project_id)}/outline`,
  requestSchema: OutlineTreeRequestSchema,
  responseSchema: OutlineTreeResponseSchema,
  policy: { csrf: "none", idempotency: "forbidden", response: "json" }
});

export class OutlineTreeContractError extends Error {
  override readonly name = "OutlineTreeContractError";
  readonly reason = "project_id_mismatch" as const;
}

export async function fetchOutlineTree(
  request: OutlineTreeRequest,
  context: QueryOperationContext
): Promise<OutlineTreeResponse> {
  const response = await requestJson(outlineTreeEndpoint, { input: request, context });
  // shared schema 校验树内归属，此处再绑定 URL 和缓存身份。
  if (response.data.project_id !== request.project_id) {
    throw new OutlineTreeContractError("Outline tree 响应项目与 URL/query identity 不一致");
  }
  return response.data;
}
