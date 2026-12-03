/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：以冻结的用户决策身份调用项目阶段推进，并校验响应项目与阶段。
 */

import { ProjectResourceSchema, StageAdvanceRequestSchema, UuidSchema } from "@narrative-maestro/shared";
import { z } from "zod";

import { defineEndpoint, requestJson, type OperationIdentity } from "../../api/client.ts";

const requestSchema = z.strictObject({
  project_id: UuidSchema.refine((id) => id === id.toLowerCase()),
  body: StageAdvanceRequestSchema
});

const endpoint = defineEndpoint({
  method: "POST",
  path: ({ project_id }) => `/api/v1/projects/${project_id}/stages/advance`,
  requestSchema,
  body: ({ body }) => body,
  responseSchema: ProjectResourceSchema.strict(),
  policy: { csrf: "required", idempotency: "required", response: "json" }
});

export class StageAdvanceResponseError extends Error {
  override readonly name = "StageAdvanceResponseError";
}

export async function submitStageAdvance(
  input: Readonly<z.input<typeof requestSchema>>,
  identity: OperationIdentity,
  assertActive: () => void
): Promise<void> {
  const response = await requestJson(endpoint, { input, context: identity, assertActive });
  if (response.data.id !== input.project_id || response.data.status !== "OUTLINE") {
    throw new StageAdvanceResponseError("阶段推进响应的项目或阶段不符合本次决策");
  }
}
