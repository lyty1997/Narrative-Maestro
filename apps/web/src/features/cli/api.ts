/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：通过网页会话管理单书配对，每次回读分别校验作品、范围和分页。
 */

import {
  CliGrantRequestSchema,
  CliGrantExtendSchema,
  CliGrantSchema,
  CliBoundGrantSchema,
  CliDirectorChatSchema,
  CliChatReceiptSchema,
  type CliBoundGrant,
  UuidSchema,
  type CliGrant,
  type CliGrantRequest
} from "@narrative-maestro/shared";
import { z } from "zod";
import {
  defineEndpoint,
  requestJson,
  type OperationIdentity,
  type RequestContext
} from "../../api/client.ts";
import { validateCursorPageMeta } from "../../api/cursor-page.ts";

const grantPath = (projectId: string): string =>
  "/api/v1/projects/" + encodeURIComponent(projectId) + "/cli-grants";
const writePolicy = { csrf: "required", idempotency: "required", response: "json" } as const;
const create = (shared: boolean) =>
  defineEndpoint({
    method: "POST",
    requestSchema: z.strictObject({ projectId: UuidSchema, body: CliGrantRequestSchema }),
    path: ({ projectId }) => grantPath(projectId),
    body: ({ body }) => body,
    responseSchema: CliGrantSchema,
    policy: shared ? { ...writePolicy, cliReadVersion: 3 } : writePolicy
  });
const extend = defineEndpoint({
  method: "POST",
  requestSchema: z.strictObject({ projectId: UuidSchema, id: UuidSchema, body: CliGrantExtendSchema }),
  path: ({ projectId, id }) => grantPath(projectId) + "/" + encodeURIComponent(id) + "/extend",
  body: ({ body }) => body,
  responseSchema: CliGrantSchema,
  policy: writePolicy
});
export async function extendGrant(grant: CliBoundGrant, expires: string, operation: CliMutation) {
  const body = { expected_expires_at: grant.expires_at, expires_at: expires };
  const { data } = await requestJson(extend, {
    input: { projectId: grant.project_id, id: grant.grant_id, body },
    ...operation
  });
  if (
    data.project_id !== grant.project_id ||
    data.grant_id !== grant.grant_id ||
    Date.parse(data.expires_at) !== Date.parse(expires)
  )
    throw new Error("延期结果未核实");
}
const remove = defineEndpoint({
  method: "POST",
  requestSchema: z.strictObject({ projectId: UuidSchema, id: UuidSchema }),
  path: ({ projectId, id }) => grantPath(projectId) + "/" + encodeURIComponent(id) + "/revoke",
  body: () => ({}),
  responseSchema: CliGrantSchema,
  policy: writePolicy
});
const limit = 20;
const detail = defineEndpoint({
  method: "GET",
  requestSchema: z.strictObject({ projectId: UuidSchema, id: UuidSchema }),
  path: ({ projectId, id }) => grantPath(projectId) + "/" + encodeURIComponent(id),
  responseSchema: CliBoundGrantSchema,
  policy: { csrf: "none", idempotency: "forbidden", response: "json", cliReadVersion: 3 }
});
const list = defineEndpoint({
  method: "GET",
  requestSchema: z.strictObject({ projectId: UuidSchema, cursor: z.string().min(1).nullable() }),
  path: ({ projectId, cursor }) => {
    const query = new URLSearchParams({ limit: String(limit) });
    if (cursor !== null) query.set("cursor", cursor);
    return grantPath(projectId) + "?" + query.toString();
  },
  responseSchema: z.array(CliBoundGrantSchema).max(limit),
  policy: { csrf: "none", idempotency: "forbidden", response: "json", cliReadVersion: 3 }
});
export interface CliMutation {
  readonly context: OperationIdentity;
  readonly assertActive: () => void;
}
export async function createGrant(
  projectId: string,
  body: CliGrantRequest,
  operation: CliMutation,
  shared = false
): Promise<CliGrant> {
  const snapshot = CliGrantRequestSchema.parse(body);
  if (snapshot.expected_grant_id === undefined) throw new Error("请先核对当前分享");
  const { data } = await requestJson(create(shared), { input: { projectId, body: snapshot }, ...operation });
  if (
    data.project_id !== projectId ||
    Boolean(data.director_chat) !== Boolean(snapshot.director_chat) ||
    JSON.stringify([...(data.history_message_ids ?? [])].sort()) !==
      JSON.stringify([...(snapshot.history_message_ids ?? [])].sort()) ||
    data.chapter_id !== (snapshot.chapter_id ?? null) ||
    JSON.stringify(data.materials) !== JSON.stringify(snapshot.materials) ||
    JSON.stringify(data.allow) !== JSON.stringify(snapshot.allow)
  )
    throw new Error("授权回执范围不符");
  return data;
}
export async function revokeGrant(projectId: string, id: string, operation: CliMutation): Promise<CliGrant> {
  const { data } = await requestJson(remove, { input: { projectId, id }, ...operation });
  if (data.project_id !== projectId || data.grant_id !== id || data.state === "active")
    throw new Error("撤回结果与本次操作不符");
  return data;
}
export async function grantPage(
  projectId: string,
  cursor: string | null,
  context: RequestContext
): Promise<{ items: CliBoundGrant[]; next: string | null; activeId: string | null }> {
  const { data, page, meta } = await requestJson(list, { input: { projectId, cursor }, context });
  const checked = validateCursorPageMeta(
    page,
    { limit, ...(cursor === null ? {} : { cursor }) },
    data.length
  );
  const activeId = meta.active_grant_id;
  if (
    activeId === undefined ||
    new Set(data.map((g) => g.grant_id)).size !== data.length ||
    (cursor === null &&
      !checked.has_more &&
      activeId !== null &&
      !data.some((g) => g.grant_id === activeId)) ||
    data.some(
      (grant) =>
        grant.project_id !== projectId || (grant.state === "active") !== (grant.grant_id === activeId)
    )
  )
    throw new Error("授权列表与作品或当前授权不符");
  return { items: data, next: checked.next_cursor, activeId };
}

// 首屏内没有活动行并不代表当前没有助手。页外记录必须仍属于这本书和原指针。
export async function grantOverview(projectId: string, context: RequestContext) {
  const page = await grantPage(projectId, null, context);
  const { items, activeId } = page;
  const active = items.find((g) => g.grant_id === activeId) ?? null;
  if (activeId === null || active) return { ...page, active };
  context.signal?.throwIfAborted();
  const { data } = await requestJson(detail, { input: { projectId, id: activeId }, context });
  if (data.project_id !== projectId || data.grant_id !== activeId || data.state !== "active")
    throw new Error("授权已变化，请重新核对");
  return { ...page, items: [data, ...items], active: data };
}
export async function activeGrant(projectId: string, context: RequestContext): Promise<CliBoundGrant | null> {
  return (await grantOverview(projectId, context)).active;
}

const ask = defineEndpoint({
  method: "POST",
  requestSchema: z.strictObject({ projectId: UuidSchema, id: UuidSchema, body: CliDirectorChatSchema }),
  path: ({ projectId, id }) => grantPath(projectId) + "/" + encodeURIComponent(id) + "/director/turns",
  body: ({ body }) => body,
  responseSchema: CliChatReceiptSchema,
  policy: writePolicy
});

export async function askExternalDirector(
  projectId: string,
  id: string,
  body: z.infer<typeof CliDirectorChatSchema>,
  operation: CliMutation
) {
  const { data } = await requestJson(ask, { input: { projectId, id, body }, ...operation });
  if (
    data.project_id !== projectId ||
    data.basis_id !== body.basis_id ||
    data.content !== body.content ||
    data.client_message_id !== body.client_message_id ||
    data.conversation_revision !== body.expected_revision ||
    data.operation + ":" + data.operation_id !== operation.context.idempotencyKey
  )
    throw new Error("待答问题与回执不符");
  return data;
}
