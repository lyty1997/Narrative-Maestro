/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：定义 Project cursor list 的 typed GET endpoint、分页响应校验与单页读取边界。
 */

import { ProjectSummarySchema, createUuidV7, type ProjectSummary } from "@narrative-maestro/shared";
import { z } from "zod";

import { defineEndpoint, requestJson, type PageMeta } from "../../api/client.ts";
import { PROJECT_LIST_PAGE_SIZE, type ProjectListPageRequest } from "../../api/query-options.ts";

const ProjectListPageRequestSchema = z
  .object({
    limit: z.literal(PROJECT_LIST_PAGE_SIZE),
    // cursor 是服务端生成的不透明值；这里只守住非空，不解析、规范化或重写内容。
    cursor: z.string().min(1).optional()
  })
  .strict();

const ProjectListDataSchema = z.array(ProjectSummarySchema).max(PROJECT_LIST_PAGE_SIZE);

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

export type ProjectListPageContractFailure =
  | "missing_page_meta"
  | "page_cursor_mismatch"
  | "page_limit_mismatch"
  | "page_has_more_mismatch"
  | "invalid_next_cursor";

export class ProjectListPageContractError extends Error {
  override readonly name = "ProjectListPageContractError";
  readonly reason: ProjectListPageContractFailure;

  constructor(reason: ProjectListPageContractFailure, message: string) {
    super(message);
    this.reason = reason;
  }
}

export type ProjectListItem = Readonly<ProjectSummary>;

export interface ProjectListPage {
  readonly items: readonly ProjectListItem[];
  readonly cursor: string | null;
  readonly next_cursor: string | null;
}

function pageContractError(
  reason: ProjectListPageContractFailure,
  message: string
): ProjectListPageContractError {
  return new ProjectListPageContractError(reason, message);
}

function validatePageMeta(
  page: PageMeta | undefined,
  request: ProjectListPageRequest,
  itemCount: number
): PageMeta {
  if (page === undefined) {
    throw pageContractError("missing_page_meta", "Project list 成功响应必须携带 page 元数据");
  }

  const expectedCursor = request.cursor ?? null;
  if (page.cursor !== expectedCursor) {
    throw pageContractError(
      "page_cursor_mismatch",
      "Project list page.cursor 必须等于本页请求使用的 opaque cursor"
    );
  }
  if (page.limit !== PROJECT_LIST_PAGE_SIZE) {
    throw pageContractError(
      "page_limit_mismatch",
      `Project list page.limit 必须固定为 ${PROJECT_LIST_PAGE_SIZE}`
    );
  }
  if (page.has_more !== (page.next_cursor !== null)) {
    throw pageContractError(
      "page_has_more_mismatch",
      "Project list has_more 必须与 next_cursor 是否存在一致"
    );
  }
  if (
    page.next_cursor !== null &&
    (page.next_cursor.length === 0 || page.next_cursor === page.cursor || itemCount === 0)
  ) {
    throw pageContractError(
      "invalid_next_cursor",
      "Project list 非终页必须携带可推进且不自循环的 opaque next_cursor"
    );
  }
  return page;
}

export async function fetchProjectListPage(
  request: ProjectListPageRequest,
  signal: AbortSignal
): Promise<ProjectListPage> {
  const response = await requestJson(projectListEndpoint, {
    input: request,
    context: { traceId: createUuidV7(), signal }
  });
  const page = validatePageMeta(response.page, request, response.data.length);
  return Object.freeze({
    items: Object.freeze(response.data.map((project) => Object.freeze(project))),
    cursor: page.cursor,
    next_cursor: page.next_cursor
  });
}
