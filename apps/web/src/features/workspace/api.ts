/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：定义 Workspace 消费的 Project detail typed GET 与资源身份校验边界。
 */

import { ProjectResourceSchema, UuidSchema, type ProjectResource } from "@narrative-maestro/shared";
import { z } from "zod";

import { defineEndpoint, requestJson } from "../../api/client.ts";
import type { ProjectDetailRequest, QueryOperationContext } from "../../api/query-options.ts";

const CanonicalProjectIdSchema = UuidSchema.refine((projectId) => projectId === projectId.toLowerCase(), {
  message: "project_id 必须是 lowercase canonical UUID"
});

const ProjectDetailRequestSchema = z
  .object({
    project_id: CanonicalProjectIdSchema
  })
  .strict();

export const projectDetailEndpoint = defineEndpoint({
  method: "GET",
  path: (request) => `/api/v1/projects/${encodeURIComponent(request.project_id)}`,
  requestSchema: ProjectDetailRequestSchema,
  responseSchema: ProjectResourceSchema.strict(),
  policy: { csrf: "none", idempotency: "forbidden", response: "json" }
});

export type ProjectDetailContractFailure = "project_id_mismatch";

export class ProjectDetailContractError extends Error {
  override readonly name = "ProjectDetailContractError";
  readonly reason: ProjectDetailContractFailure;

  constructor(reason: ProjectDetailContractFailure, message: string) {
    super(message);
    this.reason = reason;
  }
}

export async function fetchProjectDetail(
  request: ProjectDetailRequest,
  context: QueryOperationContext,
  assertActive?: () => void
): Promise<Readonly<ProjectResource>> {
  const response = await requestJson(projectDetailEndpoint, {
    input: request,
    context,
    ...(assertActive ? { assertActive } : {})
  });
  if (response.data.id !== request.project_id) {
    throw new ProjectDetailContractError(
      "project_id_mismatch",
      "Project detail 响应 ID 与 URL/query identity 不一致"
    );
  }
  return Object.freeze(response.data);
}
