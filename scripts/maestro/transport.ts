/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：固定回环地址直连本机协作接口，限制响应大小、耗时和可出现在终端的字段。
 */

import { request } from "node:http";
import { z } from "zod";
import {
  CliStatusSchema,
  type CliStatus,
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

const Failure = z.object({ error_code: ErrorCodeSchema, request_id: UuidSchema, trace_id: UuidSchema });
export interface CliConnection {
  readonly port: number;
  readonly secret: Buffer;
  readonly signal: AbortSignal;
}

export interface FailureResult {
  readonly error_code: ErrorCode;
}

export function status(connection: CliConnection): Promise<CliStatus | FailureResult> {
  return exchange(connection, "status", CliStatusSchema);
}
export function context(connection: CliConnection): Promise<CliContext | FailureResult> {
  return exchange(connection, "context", CliContextSchema);
}
export async function receipt(
  connection: CliConnection,
  id: string
): Promise<CliContributionReceipt | FailureResult> {
  const operationId = CliOperationIdSchema.parse(id);
  const data = await exchange(connection, `receipts/${operationId}`, CliContributionReceiptSchema);
  if (!("error_code" in data) && data.operation_id !== operationId) throw new Error("回执与操作号不符");
  return data;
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
    (data.operation_id !== operationId || data.basis_id !== input.basis_id || data.kind !== input.kind)
  )
    throw new Error("回执与本次交稿不符");
  return data;
}
async function exchange<T>(
  connection: CliConnection,
  path: "status" | "context" | "contributions" | `receipts/${string}`,
  schema: z.ZodType<T>,
  write?: { key: string; body: string; success: 200 | 201 }
): Promise<T | FailureResult> {
  const { port, secret, signal } = connection;
  const success = write?.success ?? 200;
  const timeout = AbortSignal.timeout(15000);
  // 每条命令只打开一次指定的 IPv4 直连。禁用全局代理连接池，不跟随 Location。
  const result = await new Promise<T | FailureResult>((resolve, reject) => {
    const req = request(
      {
        host: "127.0.0.1",
        port,
        agent: false,
        method: write ? "POST" : "GET",
        path: "/api/cli/v1/" + path,
        signal: AbortSignal.any([signal, timeout]),
        headers: {
          Host: `127.0.0.1:${port}`,
          Accept: "application/json",
          ...(write
            ? {
                "Content-Type": "application/json",
                "Content-Length": Buffer.byteLength(write.body),
                "Idempotency-Key": write.key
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
          (path === "context" && res.statusCode === 200) || res.statusCode === 422 ? 4 * 1024 * 1024 : 32768;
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
              const response = z
                .strictObject({
                  data: schema,
                  meta: z.strictObject({ request_id: UuidSchema, trace_id: UuidSchema })
                })
                .parse(body);
              resolve(response.data);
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
    req.setHeader("Authorization", `Maestro ${secret.toString("base64url")}`);
    req.end(write?.body);
  });
  return result;
}
