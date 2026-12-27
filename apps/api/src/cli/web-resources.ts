/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：从生产构建固定目录装配工作台页面和资源，匿名业务请求仍经过原 API 认证边界。
 */

import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { open, readdir, realpath } from "node:fs/promises";
import { resolve } from "node:path";
import { WEB_PROJECTS, WEB_ME, WEB_LIST, WEB_CHUNKS, workbenchMedia } from "@narrative-maestro/shared";
import type { WebRoute } from "./web-channel.ts";
import { WEB_POLICY, WEB_WORKER } from "@narrative-maestro/shared";
import { authorRoute } from "./web-adapter.ts";
import type { AppConfig } from "../config/env.ts";

export type WorkbenchApi = ((request: Request) => Promise<Response> | Response) & {
  session?: AppConfig["session"];
};

// H01 前绝不把浏览器凭据交给原站。若匿名读取意外获得成功，拒绝交付。
function anonymous(path: string, api: WorkbenchApi): WebRoute {
  return {
    method: "GET",
    path,
    stream: false,
    async *read(signal, exchange) {
      if (!exchange) throw Error();
      const result = await api(
        new Request("http://127.0.0.1" + path, { signal, headers: { "X-Trace-Id": exchange.trace } })
      );
      if (result.status !== 401 || result.headers.get("content-type")?.split(";")[0] !== "application/json") {
        await result.body?.cancel();
        throw Error();
      }
      const headers: Record<string, string> = { "content-type": "application/json" };
      for (const key of ["x-request-id", "x-trace-id"]) {
        const value = result.headers.get(key);
        if (value) headers[key] = value;
      }
      exchange.respond(result.status, headers);
      const bytes = new Uint8Array(await result.arrayBuffer());
      if (bytes.byteLength > 65536) throw Error();
      yield bytes;
    }
  };
}

// 每个脚本只允许来自此构建的同源文件或确切的内联引导内容。
function policy(html: string): string {
  const hashes = new Set<string>();
  for (const match of html.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/giu)) {
    if (match[1]) hashes.add("'sha256-" + createHash("sha256").update(match[1]).digest("base64") + "'");
  }
  return (
    "default-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'; connect-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; font-src 'self'; script-src 'self' " +
    [...hashes].join(" ")
  );
}

function asset(path: string, file: string): WebRoute {
  return {
    method: "GET",
    path,
    stream: false,
    async *read(signal, exchange) {
      const media = workbenchMedia(path);
      if (!media || !exchange || (await realpath(file)) !== file) throw Error();
      const fd = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW);
      try {
        const stat = await fd.stat();
        if (!stat.isFile() || stat.size > 16 * 1024 * 1024) throw Error();
        if (path === WEB_PROJECTS) {
          if (stat.size > 1024 * 1024) throw Error();
          const html = await fd.readFile({ signal });
          exchange.respond(200, {
            "content-type": "text/html; charset=utf-8",
            "content-security-policy": policy(html.toString("utf8"))
          });
          for (let i = 0; i < html.length; i += 65536) yield html.subarray(i, i + 65536);
          return;
        }
        exchange.respond(200, { "content-type": media });
        for await (const chunk of fd.createReadStream({ highWaterMark: 65536, signal, autoClose: false })) {
          if (!Buffer.isBuffer(chunk)) throw Error();
          yield chunk;
        }
      } finally {
        await fd.close();
      }
    }
  };
}

export async function workbenchRoutes(api: WorkbenchApi): Promise<WebRoute[]> {
  const root = resolve(import.meta.dirname, "../../../web/.next");
  const chunks = resolve(root, "static/chunks");
  const page = resolve(root, "server/app/projects.html");
  if ((await realpath(page)) !== page || (await realpath(chunks)) !== chunks)
    throw Error("缺少工作台生产构建");
  const routes = [asset(WEB_PROJECTS, page)];
  if (api.session) {
    routes.push(
      asset(WEB_WORKER, resolve(root, "../public/maestro-worker.js")),
      asset(WEB_POLICY, resolve(root, "../../../packages/shared/src/workbench-policy.mjs")),
      authorRoute("PATCH", api, api.session),
      authorRoute("GET", api, api.session),
      authorRoute("POST", api, api.session)
    );
  } else routes.push(anonymous(WEB_ME, api), anonymous(WEB_LIST, api));
  for (const item of await readdir(chunks, { withFileTypes: true })) {
    const path = WEB_CHUNKS + item.name;
    if (item.isFile() && workbenchMedia(path)) routes.push(asset(path, resolve(chunks, item.name)));
  }
  return routes;
}
