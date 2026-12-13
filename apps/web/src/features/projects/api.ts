/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：定义 Project cursor list/create 的 typed endpoint、响应校验与传输边界。
 */

import {
  ProjectCreateRequestSchema,
  ProjectResourceSchema,
  ProjectSummarySchema,
  type ProjectResource,
  type ProjectSummary
} from "@narrative-maestro/shared";
import { z } from "zod";

import { defineEndpoint, requestJson, type OperationIdentity, type RequestGuard } from "../../api/client.ts";
import {
  CursorPageContractError,
  validateCursorPageMeta,
  type CursorPageFailure
} from "../../api/cursor-page.ts";
import {
  PROJECT_LIST_PAGE_SIZE,
  type ProjectListPageRequest,
  type QueryOperationContext
} from "../../api/query-options.ts";

const ProjectListPageRequestSchema = z
  .object({
    limit: z.literal(PROJECT_LIST_PAGE_SIZE),
    // cursor 是服务端生成的不透明值；这里只守住非空，不解析、规范化或重写内容。
    cursor: z.string().min(1).optional()
  })
  .strict();

const ProjectListDataSchema = z.array(ProjectSummarySchema).max(PROJECT_LIST_PAGE_SIZE);

/** M1 create 面只允许四个字段；成本与高级设置即使由调用方伪造，也会在出站前被拒绝。 */
export const ProjectCreateFormSchema = ProjectCreateRequestSchema.pick({
  title: true,
  template_id: true,
  guidance_level: true,
  auto_advance: true
}).strict();

export type ProjectCreateBody = Readonly<z.infer<typeof ProjectCreateFormSchema>>;

export const projectListEndpoint = defineEndpoint({
  method: "GET",
  path: (request) => {
    const query = new URLSearchParams({ limit: String(request.limit) });
    if (request.cursor !== undefined) query.set("cursor", request.cursor);
    return `/api/v1/projects?${query.toString()}`;
  },
  requestSchema: ProjectListPageRequestSchema,
  responseSchema: ProjectListDataSchema,
  policy: { csrf: "none", idempotency: "forbidden", response: "json" }
});

export const projectCreateEndpoint = defineEndpoint({
  method: "POST",
  path: () => "/api/v1/projects",
  requestSchema: ProjectCreateFormSchema,
  body: (request) => request,
  responseSchema: ProjectResourceSchema.strict(),
  policy: { csrf: "required", idempotency: "required", response: "json" }
});

export type ProjectListPageContractFailure = CursorPageFailure;

export class ProjectListPageContractError extends CursorPageContractError {
  override readonly name = "ProjectListPageContractError";
}

export type ProjectListItem = Readonly<ProjectSummary>;

export interface ProjectListPage {
  readonly items: readonly ProjectListItem[];
  readonly cursor: string | null;
  readonly next_cursor: string | null;
}

export async function fetchProjectListPage(
  request: ProjectListPageRequest,
  context: QueryOperationContext
): Promise<ProjectListPage> {
  const response = await requestJson(projectListEndpoint, {
    input: request,
    context
  });
  const page = validateCursorPageMeta(
    response.page,
    request,
    response.data.length,
    ProjectListPageContractError
  );
  return Object.freeze({
    items: Object.freeze(response.data.map((project) => Object.freeze(project))),
    cursor: page.cursor,
    next_cursor: page.next_cursor
  });
}

export async function submitProjectCreate(
  body: ProjectCreateBody,
  identity: OperationIdentity,
  assertActive?: RequestGuard
): Promise<Readonly<ProjectResource>> {
  const response = await requestJson(projectCreateEndpoint, {
    input: body,
    context: identity,
    ...(assertActive && { assertActive })
  });
  return Object.freeze(response.data);
}
