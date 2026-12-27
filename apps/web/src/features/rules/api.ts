/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：读取并校验项目 Rule cursor 页，绑定筛选条件和响应身份。
 */

import {
  MaterialEntrySchema,
  type PlanVersionResource,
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

export const planTarget = z.strictObject({ projectId: UuidSchema, ruleId: UuidSchema });
export function planPath({ projectId, ruleId }: z.infer<typeof planTarget>): string {
  return `/api/v1/projects/${projectId}/materials/chapter_plan/${ruleId}`;
}
const versions = defineEndpoint({
  method: "GET",
  path: (input) =>
    planPath(input) +
    "/versions?limit=100" +
    (input.cursor ? "&cursor=" + encodeURIComponent(input.cursor) : ""),
  requestSchema: planTarget.extend({ cursor: z.string().nullable() }),
  responseSchema: z.array(MaterialEntrySchema).max(100),
  policy: { csrf: "none", idempotency: "forbidden", response: "json" }
});

// 关联不会随安排编辑而改变。必须查到关联或读完所有历史，目录缺章和首屏无记录都不能证明可选。
export async function findPlanLink(
  scope: z.infer<typeof planTarget>,
  context: QueryOperationContext
): Promise<PlanVersionResource | null> {
  const seen = new Set<string>();
  let cursor: string | null = null;
  do {
    const { data, page } = await requestJson(versions, { input: { ...scope, cursor }, context });
    const meta = validateCursorPageMeta(page, { limit: 100, ...(cursor ? { cursor } : {}) }, data.length);
    if (data.some((item) => item.kind !== "chapter_plan" || item.material_id !== scope.ruleId))
      throw new RuleListIdentityError("安排身份不符");
    const link = data.find((item) => item.operation === "link");
    if (link) return link;
    cursor = meta.next_cursor;
    if (cursor !== null) {
      if (seen.has(cursor)) throw new RuleListIdentityError("安排历史游标重复");
      seen.add(cursor);
    }
  } while (cursor !== null);
  return null;
}

const RuleListPageRequestSchema = RuleListFiltersSchema.extend({
  project_id: UuidSchema.refine((id) => id === id.toLowerCase(), { error: "project_id 必须为规范 UUID" }),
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
