/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：提供结构化请求日志能力及其 API 层边界。
 */

/**
 * 结构化 JSON 日志（对齐 m1-api-contract §3.3）：一行一事件，含 ts / level / event / request_id / trace_id 等。
 *
 * 用 pino：高性能 + child bindings（请求级 logger 继承 request_id/trace_id）+ redact 脱敏。
 * 业务调用约定：`logger.info({ event, ...fields }, message)`——event 是结构化事件名（§3.3 必打事件清单）。
 */
import pino from "pino";
import type { Logger } from "pino";
import { databaseErrorDiagnostic } from "@narrative-maestro/core";

export type AppLogger = Logger;

// 路由匹配前和失败路径也会记日志。外部协作路径可能误填配对信息，不能写入原始后缀。
export function logPath(path: string): string {
  if (path.startsWith("/api/cli/")) return "/api/cli/*";
  return path.replace(/(\/cli-(?:catalog-grants|grants|contributions))\/.*$/u, "$1/*");
}

/** 错误的自由文本只能在排除数据库错误后记录；日志字段脱敏无法撤回已经拼进字符串的 SQL 参数。 */
export function errorLogFields(error: unknown): Readonly<Record<string, string | undefined>> {
  return (
    databaseErrorDiagnostic(error) ??
    (error instanceof Error
      ? { err_message: error.message, stack: error.stack }
      : { err_message: String(error) })
  );
}

/**
 * 建根 logger。约定：
 * - `ts` 字段用 ISO 时间（覆盖 pino 默认的 `time`）；`level` 用标签（error/info）而非数字；`message` 承载人读消息。
 * - redact 脱敏：鉴权 header、cookie、各类 token / 密码路径一律不落盘（日志禁止输出密钥，TS 安全规范六）。
 */
export function createLogger(): AppLogger {
  return pino({
    level: process.env["LOG_LEVEL"] ?? "info",
    messageKey: "message",
    // 覆盖默认 time key（"time"）为契约要求的 "ts"，值用 ISO。
    timestamp: () => `,"ts":"${new Date().toISOString()}"`,
    formatters: {
      // level 输出可读标签而非数字，对齐 §3.3 的 "level":"error"。
      level: (label: string): Record<string, string> => ({ level: label })
    },
    redact: {
      paths: [
        "req.headers.authorization",
        "req.headers.cookie",
        "*.password",
        "*.invite_code",
        "*.activation_code",
        "*.setup_code",
        "*.token",
        "*.access_token",
        "*.refresh_token",
        "*.id_token",
        // session / CSRF 令牌：pino redact 按 key 段精确匹配，"*.token" 匹配不到
        // sessionToken / session_token / csrf_token，故显式补上——这些字段若随对象被记录会明文落盘。
        "*.sessionToken",
        "*.session_token",
        "*.csrf_token"
      ],
      remove: true
    }
  });
}

// 进程级根 logger；request-context middleware 用它 child 出带 request_id/trace_id 的请求级 logger。
export const rootLogger: AppLogger = createLogger();
