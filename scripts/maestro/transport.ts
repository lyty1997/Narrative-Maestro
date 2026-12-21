/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：固定回环地址直连本机协作接口，限制响应大小、耗时和可出现在终端的字段。
 */

import { request } from "node:http";
import { z } from "zod";
import {
  CliAccessSchema,
  CliHistorySchema,
  type CliHistory,
  CliChatReceiptSchema,
  CliReplyReceiptSchema,
  CliReceiptSchema,
  type CliReceipt,
  type CliTurnReceipt,
  CliProjectSchema,
  type CliAccess,
  type CliProject,
  CliContextSchema,
  type CliContext,
  CliContributionReceiptSchema,
  CliOperationIdSchema,
  type CliContributionReceipt,
  type CliContributionRequest,
  ERROR_HTTP_STATUS,
  ErrorCodeSchema,
  UuidSchema,
  type ErrorCode
} from "@narrative-maestro/shared";

import type { Command } from "./commands.ts";
const Failure = z.object({ error_code: ErrorCodeSchema, request_id: UuidSchema, trace_id: UuidSchema });
export interface CliConnection {
  readonly port: number;
  readonly secret: Buffer;
  readonly signal: AbortSignal;
}

export interface FailureResult {
  readonly error_code: ErrorCode;
}

export function status(connection: CliConnection): Promise<CliAccess | FailureResult> {
  return exchange(connection, "status", CliAccessSchema);
}
export function context(connection: CliConnection): Promise<CliContext | FailureResult> {
  return exchange(connection, "context", CliContextSchema);
}
export async function receipt(connection: CliConnection, id: string): Promise<CliReceipt | FailureResult> {
  const operationId = CliOperationIdSchema.parse(id);
  const data = await exchange(connection, `receipts/${operationId}`, CliReceiptSchema);
  if (!("error_code" in data) && data.operation_id !== operationId) throw new Error("回执与操作号不符");
  return data;
}
export async function sendTurn(
  connection: CliConnection,
  command: Extract<Command, { op: "director.reply" | "director.chat" }>
): Promise<CliTurnReceipt | FailureResult> {
  const { operation_id, basis_id, content, expected_revision } = command;
  const shared = { basis_id, content, expected_revision };
  const result =
    command.op === "director.chat"
      ? await exchange(connection, "director/turns", CliChatReceiptSchema, {
          body: JSON.stringify({ ...shared, client_message_id: command.client_message_id }),
          key: "cli.director.chat:" + operation_id,
          success: 201
        })
      : await exchange(connection, `director/turns/${command.turn_id}/reply`, CliReplyReceiptSchema, {
          body: JSON.stringify({ ...shared, executor: command.executor }),
          key: "cli.director.reply:" + operation_id,
          success: 201
        });
  if ("error_code" in result) return result;
  if (
    result.operation_id !== operation_id ||
    result.basis_id !== basis_id ||
    (command.op === "director.chat"
      ? result.operation !== "cli.director.chat" ||
        result.conversation_revision !== expected_revision ||
        result.client_message_id !== command.client_message_id ||
        result.content !== content
      : result.operation !== "cli.director.reply" ||
        result.conversation_revision !== expected_revision + 2 ||
        result.turn_id !== command.turn_id ||
        result.executor !== command.executor)
  )
    throw new Error("回执与本轮对话不符");
  return result;
}
export async function submit(
  connection: CliConnection,
  operationId: string,
  input: CliContributionRequest
): Promise<CliContributionReceipt | FailureResult> {
  const data = await exchange(connection, "contributions", CliContributionReceiptSchema, {
    key: "cli.contribution.create:" + operationId,
    body: JSON.stringify(input),
    success: 201
  });
  if (
    !("error_code" in data) &&
    (data.operation_id !== operationId ||
      data.basis_id !== input.basis_id ||
      data.kind !== input.kind ||
      data.executor !== input.executor)
  )
    throw new Error("回执与本次交稿不符");
  return data;
}
const meta = z.strictObject({ request_id: UuidSchema, trace_id: UuidSchema });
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
export async function history(
  connection: CliConnection,
  query: Extract<Command, { op: "director.history" }>
): Promise<HistoryPage | FailureResult> {
  const parameters = new URLSearchParams();
  if (query.limit !== undefined) parameters.set("limit", String(query.limit));
  if (query.cursor) parameters.set("cursor", query.cursor);
  const result = await requestBody(connection, `director/history?${parameters.toString()}`, historyPage);
  if ("error_code" in result) return result;
  const { data, page } = result;
  const count = data.messages.length / 2;
  if (
    page.cursor !== (query.cursor ?? null) ||
    page.limit !== Math.min(100, query.limit ?? 20) ||
    count > page.limit ||
    page.has_more !== (page.next_cursor !== null) ||
    (page.has_more && (page.next_cursor === page.cursor || count !== page.limit))
  )
    throw new Error("历史分页不匹配");
  return { ...data, next_cursor: page.next_cursor };
}
export interface ProjectPage {
  items: CliProject[];
  next_cursor: string | null;
}
export async function projects(
  connection: CliConnection,
  query: { q?: string; limit?: number | undefined; cursor?: string | undefined }
): Promise<ProjectPage | FailureResult> {
  const parameters = new URLSearchParams();
  if (query.q !== undefined) parameters.set("q", query.q);
  if (query.limit !== undefined) parameters.set("limit", String(query.limit));
  if (query.cursor) parameters.set("cursor", query.cursor);
  const result = await requestBody(connection, `projects?${parameters.toString()}`, bookPage);
  if ("error_code" in result) return result;
  const { data, page } = result;
  if (
    page.cursor !== (query.cursor ?? null) ||
    page.limit !== Math.min(50, query.limit ?? 20) ||
    data.length > page.limit ||
    page.has_more !== (page.next_cursor !== null) ||
    (page.has_more && (page.next_cursor === page.cursor || data.length !== page.limit)) ||
    new Set(data.map((p) => p.project_id)).size !== data.length ||
    (query.q !== undefined && data.some((p) => !p.title.includes(query.q ?? "")))
  )
    throw new Error("书目返回不匹配");
  return { items: data, next_cursor: page.next_cursor };
}
export async function project(connection: CliConnection, id: string): Promise<CliProject | FailureResult> {
  const result = await exchange(connection, `projects/${UuidSchema.parse(id)}`, CliProjectSchema);
  if (!("error_code" in result) && result.project_id !== id) throw new Error("书名与所选作品不符");
  return result;
}
type Path =
  | `director/history?${string}`
  | "director/turns"
  | `director/turns/${string}/reply`
  | "status"
  | "context"
  | "contributions"
  | `receipts/${string}`
  | `projects?${string}`
  | `projects/${string}`;
interface Write {
  key: string;
  body: string;
  success: 200 | 201;
}

interface Frame {
  port: number;
  signal: AbortSignal;
  body: string;
  success: 200 | 201;
  limit: number;
}

export function sendFrame<T>(frame: Frame, schema: z.ZodType<T>): Promise<T | FailureResult> {
  if (Buffer.byteLength(frame.body) > 4 * 1024 * 1024) throw new Error("单帧超过上限");
  return requestBody(frame, "session", schema);
}
async function exchange<T>(
  connection: CliConnection,
  path: Path,
  schema: z.ZodType<T>,
  write?: Write
): Promise<T | FailureResult> {
  const result = await requestBody(connection, path, z.strictObject({ data: schema, meta }), write);
  return "error_code" in result ? result : result.data;
}
async function requestBody<T>(
  connection: CliConnection | Frame,
  path: Path | "session",
  schema: z.ZodType<T>,
  write?: Write
): Promise<T | FailureResult> {
  const { port, signal } = connection;
  const frame = "body" in connection ? connection : undefined;
  if (!!frame !== (path === "session")) throw new Error("客户端协议不匹配");
  const body = frame?.body ?? write?.body;
  const success = frame?.success ?? write?.success ?? 200;
  const timeout = AbortSignal.timeout(frame ? 60000 : 15000);
  // 每条命令只打开一次指定的 IPv4 直连。禁用全局代理连接池，不跟随 Location。
  const result = await new Promise<T | FailureResult>((resolve, reject) => {
    const req = request(
      {
        host: "127.0.0.1",
        port,
        agent: false,
        method: body !== undefined ? "POST" : "GET",
        path: "/api/cli/v1/" + path,
        signal: AbortSignal.any([signal, timeout]),
        headers: {
          Host: `127.0.0.1:${port}`,
          Accept: "application/json",
          ...(body !== undefined
            ? {
                "Content-Type": "application/json",
                "Content-Length": Buffer.byteLength(body),
                ...(write ? { "Idempotency-Key": write.key } : { "X-Maestro-Version": "2" })
              }
            : {})
        }
      },
      (res) => {
        const chunks: Buffer[] = [];
        let size = 0;
        res.on("error", reject);
        if (
          !res.statusCode ||
          (res.statusCode !== success && res.statusCode < 400) ||
          res.headers["content-type"]?.split(";")[0] !== "application/json"
        ) {
          res.destroy();
          reject(new Error("本机接口返回异常"));
          return;
        }
        const limit =
          frame && res.statusCode === success
            ? frame.limit
            : path.startsWith("director/history?") && res.statusCode === 200
              ? 8 * 1024 * 1024
              : path === "status" && res.statusCode === 200
                ? 65536
                : ((path === "context" || path.startsWith("projects?")) && res.statusCode === 200) ||
                    res.statusCode === 422
                  ? 4 * 1024 * 1024
                  : 32768;
        res.on("data", (chunk: Buffer) => {
          size += chunk.length;
          if (size > limit) {
            res.destroy(new Error("响应过大"));
            return;
          }
          chunks.push(chunk);
        });
        res.on("end", () => {
          try {
            const body: unknown = JSON.parse(
              new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks))
            );
            if (res.statusCode === success) {
              resolve(schema.parse(body));
              return;
            }
            const { error_code } = Failure.parse(body);
            if (ERROR_HTTP_STATUS[error_code] !== res.statusCode) throw new Error("响应状态不匹配");
            resolve({ error_code });
          } catch {
            reject(new Error("本机接口响应格式错误"));
          }
        });
      }
    );
    req.on("error", reject);
    // 101 不触发普通 response。明确关闭升级套接字并结算，否则顶层 await 无结果。
    req.once("upgrade", (_res, socket) => {
      socket.destroy();
      reject(new Error("本机接口不允许切换协议"));
    });
    if ("secret" in connection)
      req.setHeader("Authorization", `Maestro ${connection.secret.toString("base64url")}`);
    req.end(body);
  });
  return result;
}
