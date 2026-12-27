/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：读取 Director 主会话的一页历史，并在写入查询缓存前校验 wire 消息和分页回显。
 */

import {
  DirectorMessageCreateRequestSchema,
  DirectorMessageResourceSchema,
  SourcedDirectorHistorySchema,
  type SourcedDirectorMessage,
  UuidSchema,
  type DirectorMessageCreateRequest,
  type DirectorMessageResource
} from "@narrative-maestro/shared";
import { z } from "zod";

import { defineEndpoint, requestJson, type OperationIdentity, type RequestGuard } from "../../api/client.ts";
import { validateCursorPageMeta } from "../../api/cursor-page.ts";
import type { QueryOperationContext } from "../../api/query-options.ts";

export const DIRECTOR_HISTORY_PAGE_SIZE = 50;

const PageRequest = z.strictObject({
  project_id: UuidSchema.refine((id) => id === id.toLowerCase()),
  limit: z.literal(DIRECTOR_HISTORY_PAGE_SIZE),
  cursor: z.string().min(1).optional()
});

const messagesEndpoint = defineEndpoint({
  method: "GET",
  path: ({ project_id, limit, cursor, include_workspace }) => {
    const query = new URLSearchParams({ limit: String(limit) });
    if (include_workspace) query.set("include_workspace", "true");
    if (cursor !== undefined) query.set("cursor", cursor);
    return `/api/v1/projects/${project_id}/director/messages?${query}`;
  },
  requestSchema: PageRequest.extend({ include_workspace: z.literal(true).optional() }),
  responseSchema: z.array(DirectorMessageResourceSchema).max(DIRECTOR_HISTORY_PAGE_SIZE),
  policy: { csrf: "none", idempotency: "forbidden", response: "json" }
});

const SourceRequest = PageRequest.extend({ limit: z.int().min(1).max(100) });
const sourcedEndpoint = defineEndpoint({
  method: "GET",
  path: ({ project_id, limit, cursor }) => {
    const query = new URLSearchParams({ limit: String(limit), include_source: "true" });
    if (cursor !== undefined) query.set("cursor", cursor);
    return `/api/v1/projects/${project_id}/director/messages?${query}`;
  },
  requestSchema: SourceRequest,
  responseSchema: SourcedDirectorHistorySchema,
  policy: { csrf: "none", idempotency: "forbidden", response: "json" }
});
export async function fetchSourcedDirectorPage(
  request: z.infer<typeof SourceRequest>,
  context: QueryOperationContext,
  assertActive?: () => void
) {
  const response = await requestJson(sourcedEndpoint, {
    input: request,
    context,
    ...(assertActive ? { assertActive } : {})
  });
  const groups = response.data.messages.filter((m) => m.role === "user").length;
  const page = validateCursorPageMeta(
    response.page,
    { limit: request.limit, ...(request.cursor === undefined ? {} : { cursor: request.cursor }) },
    groups
  );
  if (groups > request.limit) throw new Error("对话超出本页范围");
  return { ...response.data, cursor: page.cursor, next_cursor: page.next_cursor };
}

const sendEndpoint = defineEndpoint({
  method: "POST",
  path: ({ project_id }) => `/api/v1/projects/${project_id}/director/messages`,
  requestSchema: z.strictObject({
    project_id: UuidSchema.refine((id) => id === id.toLowerCase()),
    body: DirectorMessageCreateRequestSchema
  }),
  body: ({ body }) => body,
  // 成功 envelope 仍由 transport 校验；data 的半响应必须交给 reconciler 留证和触发 GET。
  responseSchema: z.unknown(),
  policy: { csrf: "required", idempotency: "required", response: "json" }
});

export type MessageOrigin = Pick<SourcedDirectorMessage, "id" | "source" | "executor">;
export interface DirectorHistoryPage {
  readonly origins?: readonly MessageOrigin[];
  readonly conversationRevision?: number;
  readonly items: readonly Readonly<DirectorMessageResource>[];
  readonly cursor: string | null;
  readonly next_cursor: string | null;
}

export async function fetchDirectorMessagesPage(
  request: Readonly<{ project_id: string; limit: typeof DIRECTOR_HISTORY_PAGE_SIZE; cursor?: string }>,
  context: QueryOperationContext,
  assertActive?: () => void,
  withSource = false,
  includeWorkspace = false
): Promise<DirectorHistoryPage> {
  if (withSource) {
    const { messages, conversation_revision, cursor, next_cursor } = await fetchSourcedDirectorPage(
      request,
      context,
      assertActive
    );
    // 原消息按严格协议参加合并和冲突检查，来源仅用作展示。
    const origins: MessageOrigin[] = [];
    const items = messages.map(({ source, executor, ...message }) => {
      origins.push({ id: message.id, source, executor });
      return message;
    });
    return { items, origins, conversationRevision: conversation_revision, cursor, next_cursor };
  }
  const response = await requestJson(messagesEndpoint, {
    input: includeWorkspace ? { ...request, include_workspace: true } : request,
    context,
    ...(assertActive ? { assertActive } : {})
  });
  const page = validateCursorPageMeta(response.page, request, response.data.length);
  return { items: response.data, cursor: page.cursor, next_cursor: page.next_cursor };
}

export async function sendDirectorMessage(
  projectId: string,
  body: Readonly<DirectorMessageCreateRequest>,
  identity: OperationIdentity,
  assertActive?: RequestGuard
): Promise<unknown> {
  const response = await requestJson(sendEndpoint, {
    input: { project_id: projectId, body },
    context: identity,
    ...(assertActive ? { assertActive } : {})
  });
  return response.data;
}
