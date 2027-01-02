/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：网页书目确认与撤回，绑定当前登录，选取时核对完整作品列表和返回的授权范围。
 */

import { z } from "zod";
import {
  CliCatalogGrantSchema,
  CliBoundCatalogGrantSchema,
  CliCatalogRequestSchema,
  UuidSchema,
  type CliCatalogGrant,
  type CliCatalogRequest
} from "@narrative-maestro/shared";
import { defineEndpoint, requestJson, type RequestContext } from "../../api/client.ts";
import { validateCursorPageMeta } from "../../api/cursor-page.ts";
import { PROJECT_LIST_PAGE_SIZE, createQueryOperationContextOwner } from "../../api/query-options.ts";
import { fetchProjectListPage } from "../projects/api.ts";
import type { CliMutation } from "./api.ts";
import { pages } from "./materials.ts";

const url = "/api/v1/cli-catalog-grants";
const policy = { csrf: "required", idempotency: "required", response: "json" } as const;
const issue = (shared: boolean) =>
  defineEndpoint({
    method: "POST",
    requestSchema: CliCatalogRequestSchema,
    path: () => url,
    body: (body) => body,
    responseSchema: CliCatalogGrantSchema,
    policy: shared ? { ...policy, cliReadVersion: 3 } : policy
  });
const revoke = defineEndpoint({
  method: "POST",
  requestSchema: UuidSchema,
  path: (id) => url + "/" + encodeURIComponent(id) + "/revoke",
  body: () => ({}),
  responseSchema: CliCatalogGrantSchema,
  policy
});
const limit = 20;
const list = defineEndpoint({
  method: "GET",
  requestSchema: z.string().min(1).nullable(),
  path: (cursor) => {
    const query = new URLSearchParams({ limit: String(limit) });
    if (cursor) query.set("cursor", cursor);
    return url + "?" + query.toString();
  },
  responseSchema: z.array(CliBoundCatalogGrantSchema).max(limit),
  policy: { csrf: "none", idempotency: "forbidden", response: "json", cliReadVersion: 3 }
});
export interface BookChoice {
  id: string;
  title: string;
}
export async function catalogBooks(signal: AbortSignal): Promise<BookChoice[]> {
  const context = createQueryOperationContextOwner()(signal);
  const books = await pages<BookChoice>((query) =>
    fetchProjectListPage({ ...query, limit: PROJECT_LIST_PAGE_SIZE }, context)
  );
  return books.map(({ id, title }) => ({ id, title }));
}
export async function catalogPage(cursor: string | null, context: RequestContext) {
  const { data, page } = await requestJson(list, { input: cursor, context });
  const valid = validateCursorPageMeta(page, { limit, ...(cursor ? { cursor } : {}) }, data.length);
  return { items: data, next: valid.next_cursor };
}
export async function saveCatalog(
  input: CliCatalogRequest | string,
  operation: CliMutation,
  shared = false
): Promise<CliCatalogGrant> {
  if (typeof input === "string") {
    const { data } = await requestJson(revoke, { input, ...operation });
    if (data.grant_id !== input || data.state === "active") throw new Error("收回的许可不符");
    return data;
  }
  const { data } = await requestJson(issue(shared), { input, ...operation });
  if (JSON.stringify(data.project_ids) !== JSON.stringify(input.project_ids)) throw new Error("作品清单不符");
  return data;
}
