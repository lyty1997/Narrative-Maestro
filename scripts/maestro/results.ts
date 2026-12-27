/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：仓库入口和原生入口按同一条命令核对成功响应、原轮回执和分页。
 */

import { z } from "zod";
import {
  CliAccessSchema,
  CliSessionStatusSchema,
  type CliSessionStatus,
  type CliAccess,
  CliContextSchema,
  type CliContext,
  CliHistorySchema,
  type CliHistory,
  CliChatReceiptSchema,
  CliReplyReceiptSchema,
  CliReceiptSchema,
  type CliReceipt,
  CliProjectSchema,
  type CliProject,
  CliContributionReceiptSchema,
  UuidSchema
} from "@narrative-maestro/shared";
import { checkReceipt, expectedReceipt } from "./receipts.ts";
import type { Command } from "./commands.ts";
import type { FailureResult } from "./transport.ts";

export const meta = z.strictObject({ request_id: UuidSchema, trace_id: UuidSchema });
const cursor = z
  .string()
  .regex(/^[A-Za-z0-9_-]{1,2048}$/u)
  .nullable();
const bookPage = z.strictObject({
  data: z.array(CliProjectSchema).max(50),
  page: z.strictObject({ cursor, next_cursor: cursor, limit: z.int().min(1).max(50), has_more: z.boolean() }),
  meta
});
const historyPage = z.strictObject({
  data: CliHistorySchema,
  page: bookPage.shape.page.extend({ limit: z.int().min(1).max(100) }),
  meta
});
export type HistoryPage = CliHistory & { next_cursor: string | null };

export interface ProjectPage {
  items: CliProject[];
  next_cursor: string | null;
}

export type Action = Exclude<Command, { op: "exit" }>;
export type Result =
  | HistoryPage
  | FailureResult
  | CliAccess
  | CliSessionStatus
  | CliContext
  | CliReceipt
  | CliProject
  | ProjectPage;
type Receive = <T>(schema: z.ZodType<T>) => Promise<T | FailureResult>;

async function data<T>(read: Receive, schema: z.ZodType<T>): Promise<T | FailureResult> {
  const envelope = await read(z.strictObject({ data: schema, meta }));
  return "error_code" in envelope ? envelope : envelope.data;
}
async function history(read: Receive, query: Extract<Action, { op: "director.history" }>, version: 1 | 2) {
  const result = await read(historyPage);
  if ("error_code" in result) return result;
  const { data, page } = result;
  const count = data.messages.length / 2;
  if (
    page.cursor !== (query.cursor ?? null) ||
    page.limit !== Math.min(100, query.limit ?? 20) ||
    count > page.limit ||
    page.has_more !== (page.next_cursor !== null) ||
    (page.has_more &&
      (page.next_cursor === page.cursor || count === 0 || (version === 1 && count !== page.limit)))
  )
    throw new Error("历史分页不匹配");
  return { ...data, next_cursor: page.next_cursor };
}

async function projects(read: Receive, query: Extract<Action, { op: "project.list" | "project.search" }>) {
  const result = await read(bookPage);
  if ("error_code" in result) return result;
  const { data, page } = result;
  if (
    page.cursor !== (query.cursor ?? null) ||
    page.limit !== Math.min(50, query.limit ?? 20) ||
    data.length > page.limit ||
    page.has_more !== (page.next_cursor !== null) ||
    (page.has_more && (page.next_cursor === page.cursor || data.length !== page.limit)) ||
    new Set(data.map((p) => p.project_id)).size !== data.length ||
    (query.op === "project.search" && data.some((p) => !p.title.includes(query.q)))
  )
    throw new Error("书目返回不匹配");
  return { items: data, next_cursor: page.next_cursor };
}

async function turn(read: Receive, command: Extract<Action, { op: "director.chat" | "director.reply" }>) {
  const result =
    command.op === "director.chat"
      ? await data(read, CliChatReceiptSchema)
      : await data(read, CliReplyReceiptSchema);
  if ("error_code" in result) return result;
  checkReceipt(expectedReceipt(command), result);
  return result;
}

export async function readResult(command: Action, version: 1 | 2, read: Receive): Promise<Result> {
  switch (command.op) {
    case "status":
      return version === 2 ? data(read, CliSessionStatusSchema) : data(read, CliAccessSchema);
    case "context":
      return data(read, CliContextSchema);
    case "director.history":
      return history(read, command, version);
    case "director.chat":
    case "director.reply":
      return turn(read, command);
    case "project.list":
    case "project.search":
      return projects(read, command);
    case "project.show": {
      const selected = await data(read, CliProjectSchema);
      if (!("error_code" in selected) && selected.project_id !== command.project_id)
        throw new Error("书名与所选作品不符");
      return selected;
    }
    case "receipt": {
      const original = await data(read, CliReceiptSchema);
      if (!("error_code" in original) && original.operation_id !== command.operation_id)
        throw new Error("回执与操作号不符");
      return original;
    }
    case "submit": {
      const receipt = await data(read, CliContributionReceiptSchema);
      if (!("error_code" in receipt)) checkReceipt(expectedReceipt(command), receipt);
      return receipt;
    }
  }
}
