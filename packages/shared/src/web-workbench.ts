/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：共享自部署工作台路由、请求上限与响应类型，独立于配对、MCP 及登录凭据。
 */

import { DRAFT_REQUEST_BYTES } from "./draft-ranges.ts";
import { workbenchApi, workbenchQueries } from "./workbench-policy.mjs";
export { workbenchApi, writerStream, responseFields } from "./workbench-policy.mjs";

export const WEB_POLICY = "/packages/shared/src/workbench-policy.mjs";
export function chapterWorkbenchPath(id: string, view: keyof typeof workbenchQueries): string {
  return "/api/v1/chapters/" + id + "/workbench?" + workbenchQueries[view];
}
export const WEB_AUTHORITY = "workbench.localhost";
export const WEB_OPEN = "web.open ";
export const WEB_CHANNEL = "x-maestro-web-channel";
// 仅用于 SSH 内部的单条 HTTP/2 流。不得加入浏览器可提交的 WEB_FIELDS。
export const WEB_DELIVERY = "x-maestro-web-delivery";
export const WEB_DELIVERY_VERSION = "trailers-v1";
export const WEB_COMPLETE = "x-maestro-web-complete";
export const WEB_COMPLETE_VALUE = "1";
export const WEB_STREAMS = 8;
export const WEB_PROJECTS = "/projects";
export const WEB_ME = "/api/v1/auth/me";
export const WEB_LIST = "/api/v1/projects?limit=20";
export const WEB_CHUNKS = "/_next/static/chunks/";

export const WEB_WORKER = "/maestro-worker.js";
export const WEB_REF = "x-maestro-web-session";
export const WEB_CSRF = "/api/auth/csrf";
export const WEB_LOGIN = "/api/auth/login";
export const WEB_LOGOUT = "/api/auth/logout";
export const WEB_FIELDS = [WEB_REF, "x-csrf-token", "x-maestro-version", "idempotency-key"] as const;
export function webLimit(path: string) {
  if (path === WEB_LOGIN) return 2048;
  if (path.endsWith("/draft")) return DRAFT_REQUEST_BYTES;
  if (/\/(?:rules|outlines)(?:\/[a-f0-9-]{36})?$/u.test(path)) return 256 * 1024;
  return 65536;
}

// 不解码或规范化来自网络的路径。服务端还要按本次发布实际存在的资源逐一核对。
export function workbenchMedia(path: string): string | undefined {
  if (path === WEB_PROJECTS) return "text/html";
  if (path === WEB_WORKER || path === WEB_POLICY) return "text/javascript";
  if (workbenchApi("GET", path) || workbenchApi("POST", path) || workbenchApi("PATCH", path))
    return "application/json";
  if (!path.startsWith(WEB_CHUNKS)) return;
  const name = path.slice(WEB_CHUNKS.length);
  if (!/^[A-Za-z0-9_~-][A-Za-z0-9_~.-]{0,159}\.(?:js|css)$/u.test(name) || name.includes("..")) return;
  return name.endsWith(".js") ? "text/javascript" : "text/css";
}
