/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：固定回环地址直连本机协作接口，限制响应大小、耗时和可出现在终端的字段。
 */

import { request } from "node:http";
import { z } from "zod";
import {
  CLI_FRAME_BYTES,
  CLI_REQUEST_MS,
  ERROR_HTTP_STATUS,
  ErrorCodeSchema,
  UuidSchema,
  type ErrorCode
} from "@narrative-maestro/shared";
import { readResult, type Action, type Result } from "./results.ts";
const Failure = z.object({ error_code: ErrorCodeSchema, request_id: UuidSchema, trace_id: UuidSchema });
export function readResponse<T>(
  bytes: Buffer,
  schema: z.ZodType<T>,
  expected: { success: number; status: number } | { limit: number }
): T | FailureResult {
  if ("limit" in expected && bytes.length > expected.limit) throw new Error("响应过大");
  const body: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  // SSH 沿用同一封套，不新增 HTTP 状态字段。错误只向助手返回错误码。
  if (
    "status" in expected
      ? expected.status === expected.success
      : !(typeof body === "object" && body !== null && "error_code" in body)
  ) {
    return schema.parse(body);
  }
  const { error_code } = Failure.parse(body);
  if ("status" in expected && ERROR_HTTP_STATUS[error_code] !== expected.status)
    throw new Error("响应状态不匹配");
  return { error_code };
}

export interface CliConnection {
  readonly port: number;
  readonly secret: Buffer;
  readonly signal: AbortSignal;
}

export interface FailureResult {
  readonly error_code: ErrorCode;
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
  if (Buffer.byteLength(frame.body) > CLI_FRAME_BYTES) throw new Error("单帧超过上限");
  return requestBody(frame, "session", schema);
}
// 只有原仓库命令可以选择旧路径。原生客户端只提交完整的 v2 帧。
export function sendLegacy(connection: CliConnection, command: Action): Promise<Result> {
  const get = (path: Path, write?: Write) =>
    readResult(command, 1, (schema) => requestBody(connection, path, schema, write));
  switch (command.op) {
    case "status":
    case "context":
      return get(command.op);
    case "project.show":
      return get(`projects/${command.project_id}`);
    case "receipt":
      return get(`receipts/${command.operation_id}`);
    case "project.search":
    case "project.list":
    case "director.history": {
      const parameters = new URLSearchParams();
      if (command.op === "project.search") parameters.set("q", command.q);
      if (command.limit !== undefined) parameters.set("limit", String(command.limit));
      if (command.cursor) parameters.set("cursor", command.cursor);
      return get(
        command.op === "director.history"
          ? `director/history?${parameters.toString()}`
          : `projects?${parameters.toString()}`
      );
    }
    case "director.chat":
    case "director.reply": {
      const { basis_id, content, expected_revision, operation_id } = command;
      const shared = { basis_id, content, expected_revision };
      return command.op === "director.chat"
        ? get("director/turns", {
            body: JSON.stringify({ ...shared, client_message_id: command.client_message_id }),
            key: "cli.director.chat:" + operation_id,
            success: 201
          })
        : get(`director/turns/${command.turn_id}/reply`, {
            body: JSON.stringify({ ...shared, executor: command.executor }),
            key: "cli.director.reply:" + operation_id,
            success: 201
          });
    }
    case "submit": {
      const { operation_id, basis_id, kind, text, executor } = command;
      return get("contributions", {
        body: JSON.stringify({ basis_id, kind, text, executor }),
        key: "cli.contribution.create:" + operation_id,
        success: 201
      });
    }
  }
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
  const timeout = AbortSignal.timeout(frame ? CLI_REQUEST_MS : 15000);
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
            if (!res.statusCode) throw new Error("未收到状态码");
            resolve(readResponse(Buffer.concat(chunks), schema, { status: res.statusCode, success }));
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
