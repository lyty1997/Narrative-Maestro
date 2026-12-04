/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：读取并校验项目 Rule cursor 页，绑定筛选条件和响应身份。
 */

import {
  RuleListFiltersSchema,
  RuleResourceSchema,
  UuidSchema,
  type RuleResource
} from "@narrative-maestro/shared";
import { z } from "zod";

import { ApiClientContractError, defineEndpoint, requestJson } from "../../api/client.ts";
import { CursorPageContractError, validateCursorPageMeta } from "../../api/cursor-page.ts";
import {
  RULE_LIST_PAGE_SIZE,
  type QueryOperationContext,
  type RuleListPageRequest
} from "../../api/query-options.ts";

const RuleListPageRequestSchema = RuleListFiltersSchema.extend({
  project_id: UuidSchema.refine((id) => id === id.toLowerCase(), { message: "project_id 必须为规范 UUID" }),
  limit: z.literal(RULE_LIST_PAGE_SIZE),
  cursor: z.string().min(1).optional()
});

export const ruleListEndpoint = defineEndpoint({
  method: "GET",
  path: (request) => {
    const query = new URLSearchParams({ limit: String(request.limit) });
    if (request.chapter_number !== undefined) query.set("chapter_number", String(request.chapter_number));
    if (request.volume_id !== undefined) query.set("volume_id", request.volume_id);
    if (request.cursor !== undefined) query.set("cursor", request.cursor);
    return `/api/v1/projects/${encodeURIComponent(request.project_id)}/rules?${query.toString()}`;
  },
  requestSchema: RuleListPageRequestSchema,
  responseSchema: z.array(RuleResourceSchema).max(RULE_LIST_PAGE_SIZE),
  policy: { csrf: "none", idempotency: "forbidden", response: "json" }
});

export class RuleListPageContractError extends CursorPageContractError {
  override readonly name = "RuleListPageContractError";
}

export class RuleListIdentityError extends Error {
  override readonly name = "RuleListIdentityError";
}

export interface RuleListScope {
  readonly projectId: string;
  readonly chapterNumber: number | null;
  readonly volumeId: string | null;
}

export interface RuleListPage {
  readonly scope: RuleListScope;
  readonly items: readonly Readonly<RuleResource>[];
  readonly cursor: string | null;
  readonly next_cursor: string | null;
}

/** 严格验证服务端页范围，不在浏览器排序或填充数据。 */
export async function fetchRuleListPage(
  request: RuleListPageRequest,
  context: QueryOperationContext
): Promise<RuleListPage> {
  const parsed = RuleListPageRequestSchema.safeParse(request);
  if (!parsed.success) throw new ApiClientContractError("invalid_request", "Rule list 请求不符合合同");
  // 身份只使用发出请求时的快照；调用方稍后修改入参不得改变响应校验或缓存归属。
  const snapshot = Object.freeze(parsed.data);
  const response = await requestJson(ruleListEndpoint, { input: snapshot, context });
  const page = validateCursorPageMeta(
    response.page,
    { limit: snapshot.limit, ...(snapshot.cursor === undefined ? {} : { cursor: snapshot.cursor }) },
    response.data.length,
    RuleListPageContractError
  );
  for (const rule of response.data) {
    if (
      rule.project_id.toLowerCase() !== snapshot.project_id.toLowerCase() ||
      (snapshot.chapter_number !== undefined && rule.chapter_number !== snapshot.chapter_number) ||
      (snapshot.volume_id !== undefined && rule.volume_id.toLowerCase() !== snapshot.volume_id.toLowerCase())
    )
      throw new RuleListIdentityError("Rule 列表响应与项目或筛选条件不一致");
  }
  return Object.freeze({
    scope: Object.freeze({
      projectId: snapshot.project_id,
      chapterNumber: snapshot.chapter_number ?? null,
      volumeId: snapshot.volume_id ?? null
    }),
    items: Object.freeze(response.data.map((rule) => Object.freeze(rule))),
    cursor: page.cursor,
    next_cursor: page.next_cursor
  });
}
