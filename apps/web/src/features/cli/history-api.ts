/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：核实作者查阅的结果归属、筛选条件、分页和原始回执，限于当前登录。
 */

import { z } from "zod";
import {
  CliContributionDetailSchema,
  CliContributionReceiptSchema,
  CliOperationIdSchema,
  UuidSchema,
  type CliContributionReceipt,
  type CliContributionDetail
} from "@narrative-maestro/shared";
import { defineEndpoint, requestJson, type RequestContext } from "../../api/client.ts";
import { validateCursorPageMeta } from "../../api/cursor-page.ts";

const pageSize = 12;
const policy = { csrf: "none", idempotency: "forbidden", response: "json" } as const;
const root = (id: string) => "/api/v1/projects/" + encodeURIComponent(id) + "/cli-contributions";
const Filter = z.strictObject({
  chapterId: UuidSchema.nullable(),
  operationId: CliOperationIdSchema.nullable()
});
export type HistoryFilter = z.infer<typeof Filter>;
const list = defineEndpoint({
  method: "GET",
  requestSchema: z.strictObject({
    projectId: UuidSchema,
    filter: Filter,
    cursor: z.string().min(1).nullable()
  }),
  path: ({ projectId, filter, cursor }) => {
    const query = new URLSearchParams({ limit: String(pageSize) });
    if (cursor) query.set("cursor", cursor);
    if (filter.chapterId) query.set("chapter_id", filter.chapterId);
    if (filter.operationId) query.set("operation_id", filter.operationId);
    return root(projectId) + "?" + query.toString();
  },
  responseSchema: z.array(CliContributionReceiptSchema).max(pageSize),
  policy
});
const detail = defineEndpoint({
  method: "GET",
  requestSchema: z.strictObject({ projectId: UuidSchema, id: UuidSchema }),
  path: ({ projectId, id }) => root(projectId) + "/" + encodeURIComponent(id),
  responseSchema: CliContributionDetailSchema,
  policy
});

export async function contributionPage(
  projectId: string,
  filter: HistoryFilter,
  cursor: string | null,
  context: RequestContext
): Promise<{ items: CliContributionReceipt[]; next: string | null }> {
  const { data, page } = await requestJson(list, { input: { projectId, filter, cursor }, context });
  const checked = validateCursorPageMeta(
    page,
    { limit: pageSize, ...(cursor ? { cursor } : {}) },
    data.length
  );
  const seen = new Set<string>();
  for (const item of data) {
    if (
      item.project_id !== projectId ||
      (filter.chapterId !== null && item.chapter_id !== filter.chapterId) ||
      (filter.operationId !== null && item.operation_id !== filter.operationId) ||
      seen.has(item.contribution_id)
    )
      throw new Error("收到的建议与当前范围不符");
    seen.add(item.contribution_id);
  }
  return { items: data, next: checked.next_cursor };
}

export async function contributionDetail(
  projectId: string,
  receipt: CliContributionReceipt,
  context: RequestContext
): Promise<CliContributionDetail> {
  if (receipt.project_id !== projectId) throw new Error("请重新选择本书的建议");
  const { data } = await requestJson(detail, { input: { projectId, id: receipt.contribution_id }, context });
  for (const field of CliContributionReceiptSchema.keyof().options) {
    if (data[field] !== receipt[field]) throw new Error("建议与所选记录不符");
  }
  return data;
}

export async function adoptedDraft(
  projectId: string,
  chapterId: string,
  id: string,
  context: RequestContext
): Promise<Pick<CliContributionDetail, "text" | "executor">> {
  const { data } = await requestJson(detail, { input: { projectId, id }, context });
  if (
    data.kind !== "draft" ||
    data.project_id !== projectId ||
    data.chapter_id !== chapterId ||
    data.contribution_id !== id
  )
    throw new Error("未取得上次采纳的候选稿");
  return { text: data.text, executor: data.executor };
}
