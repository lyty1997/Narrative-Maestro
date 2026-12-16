/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：通过网页会话管理单书配对，每次回读分别校验作品、范围和分页。
 */

import {
  CliGrantRequestSchema,
  CliGrantSchema,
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
const create = defineEndpoint({
  method: "POST",
  requestSchema: z.strictObject({ projectId: UuidSchema, body: CliGrantRequestSchema }),
  path: ({ projectId }) => grantPath(projectId),
  body: ({ body }) => body,
  responseSchema: CliGrantSchema,
  policy: writePolicy
});
const remove = defineEndpoint({
  method: "POST",
  requestSchema: z.strictObject({ projectId: UuidSchema, id: UuidSchema }),
  path: ({ projectId, id }) => grantPath(projectId) + "/" + encodeURIComponent(id) + "/revoke",
  body: () => ({}),
  responseSchema: CliGrantSchema,
  policy: writePolicy
});
const limit = 20;
const list = defineEndpoint({
  method: "GET",
  requestSchema: z.strictObject({ projectId: UuidSchema, cursor: z.string().min(1).nullable() }),
  path: ({ projectId, cursor }) => {
    const query = new URLSearchParams({ limit: String(limit) });
    if (cursor !== null) query.set("cursor", cursor);
    return grantPath(projectId) + "?" + query.toString();
  },
  responseSchema: z.array(CliGrantSchema).max(limit),
  policy: { csrf: "none", idempotency: "forbidden", response: "json" }
});
export interface CliMutation {
  readonly context: OperationIdentity;
  readonly assertActive: () => void;
}
export async function createGrant(
  projectId: string,
  body: CliGrantRequest,
  operation: CliMutation
): Promise<CliGrant> {
  const snapshot = CliGrantRequestSchema.parse(body);
  const { data } = await requestJson(create, { input: { projectId, body: snapshot }, ...operation });
  if (
    data.project_id !== projectId ||
    Boolean(data.director_chat) !== Boolean(snapshot.director_chat) ||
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
): Promise<{ items: CliGrant[]; next: string | null }> {
  const { data, page } = await requestJson(list, { input: { projectId, cursor }, context });
  const checked = validateCursorPageMeta(
    page,
    { limit, ...(cursor === null ? {} : { cursor }) },
    data.length
  );
  if (data.some((grant) => grant.project_id !== projectId)) throw new Error("授权列表与作品不符");
  return { items: data, next: checked.next_cursor };
}
