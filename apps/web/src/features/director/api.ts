/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：读取 Director 主会话的一页历史，并在写入查询缓存前校验 wire 消息和分页回显。
 */

import {
  DirectorMessageCreateRequestSchema,
  DirectorMessageResourceSchema,
  UuidSchema,
  type DirectorMessageCreateRequest,
  type DirectorMessageResource
} from "@narrative-maestro/shared";
import { z } from "zod";

import { defineEndpoint, requestJson, type OperationIdentity } from "../../api/client.ts";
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
  path: ({ project_id, limit, cursor }) => {
    const query = new URLSearchParams({ limit: String(limit) });
    if (cursor !== undefined) query.set("cursor", cursor);
    return `/api/v1/projects/${project_id}/director/messages?${query}`;
  },
  requestSchema: PageRequest,
  responseSchema: z.array(DirectorMessageResourceSchema).max(DIRECTOR_HISTORY_PAGE_SIZE),
  policy: { csrf: "none", idempotency: "forbidden", response: "json" }
});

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

export interface DirectorHistoryPage {
  readonly items: readonly Readonly<DirectorMessageResource>[];
  readonly cursor: string | null;
  readonly next_cursor: string | null;
}

export async function fetchDirectorMessagesPage(
  request: Readonly<{ project_id: string; limit: typeof DIRECTOR_HISTORY_PAGE_SIZE; cursor?: string }>,
  context: QueryOperationContext,
  assertActive?: () => void
): Promise<DirectorHistoryPage> {
  const response = await requestJson(messagesEndpoint, {
    input: request,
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
  assertActive?: () => void
): Promise<unknown> {
  const response = await requestJson(sendEndpoint, {
    input: { project_id: projectId, body },
    context: identity,
    ...(assertActive ? { assertActive } : {})
  });
  return response.data;
}
