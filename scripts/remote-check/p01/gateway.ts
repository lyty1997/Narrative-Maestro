/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：在独占本机监听器上验证 P01 固定页面、合成会话和分段事件。
 */

import { createHash } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { bindLoopback, listenWorkbench, type LocalListener } from "../../native/web-listener.ts";
import { once } from "node:events";
import { hex, type Route, type Source } from "./channel.ts";
import { page, app, worker, style } from "./assets.ts";

const styleHash = createHash("sha256").update(style).digest("base64");
const expected = { page, script: app, worker };
type Observed = (page: "/start" | "/check") => void;

const paths = new Map<string, Route>([
  ["/start", "page"],
  ["/check", "page"],
  ["/app.js", "script"],
  ["/worker.js", "worker"],
  ["/login", "login"],
  ["/sample", "sample"],
  ["/events", "events"]
]);

function deny(res: ServerResponse, code: number): void {
  if (res.headersSent) res.destroy();
  else res.writeHead(code).end();
}

function permitted(req: IncomingMessage, origin: string): Route | undefined {
  const h = req.headers,
    route = paths.get(req.url ?? "");
  if (
    !route ||
    req.socket.remoteAddress !== "127.0.0.1" ||
    req.headersDistinct["host"]?.length !== 1 ||
    "http://" + (h.host ?? "") !== origin ||
    req.method !== (route === "login" ? "POST" : "GET") ||
    h["transfer-encoding"] ||
    Number(h["content-length"] ?? 0) !== 0 ||
    h.authorization ||
    (h.origin !== undefined && h.origin !== origin)
  )
    return;
  const site = h["sec-fetch-site"];
  if (route === "page")
    return (site === "none" || site === "same-origin") && h["sec-fetch-dest"] === "document"
      ? route
      : undefined;
  if (site !== "same-origin") return;
  if (route === "script" || route === "worker") return route;
  if (h["x-p01"] !== "synthetic" || h.cookie || (route === "login" && h.origin !== origin)) return;
  return route;
}

async function serve(
  req: IncomingMessage,
  res: ServerResponse,
  id: string,
  port: number,
  source: Source,
  signal: AbortSignal,
  observed?: Observed
): Promise<void> {
  res.setHeader(
    "Content-Security-Policy",
    "default-src 'none'; style-src 'sha256-" +
      styleHash +
      "'; script-src 'self'; worker-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'"
  );
  const origin = "http://nm-" + id + ".localhost:" + String(port);
  // 仅记录图形预验中的渲染完成信号，不上送 SSH，也不据此授予任何权限。
  if (req.url === "/observed") {
    const name = req.headers["x-p01-page"];
    if (
      req.method !== "POST" ||
      req.headers.origin !== origin ||
      "http://" + (req.headers.host ?? "") !== origin ||
      req.headersDistinct["host"]?.length !== 1 ||
      req.headers["sec-fetch-site"] !== "same-origin" ||
      req.headers["x-p01"] !== "synthetic" ||
      (name !== "/start" && name !== "/check")
    ) {
      deny(res, 403);
      return;
    }
    observed?.(name);
    res.writeHead(204).end();
    return;
  }
  const route = permitted(req, origin);
  const token = req.headers["x-maestro-web-session"] ?? "-";
  if (!route || typeof token !== "string" || (token !== "-" && !hex.test(token))) {
    deny(res, 403);
    return;
  }
  let line = "",
    count = 0;
  for await (const value of source({ id, port, route, token, signal })) {
    signal.throwIfAborted();
    count++;
    if (value === "DENIED" && count === 1) {
      deny(res, 401);
      return;
    }
    if (route === "events") {
      if (count > 2 || value !== (count === 1 ? "EVENT first" : "EVENT second")) {
        deny(res, 502);
        return;
      }
      if (count === 1) res.setHeader("Content-Type", "text/event-stream");
      if (!res.write("data: " + value.slice(6) + "\n\n")) await once(res, "drain", { signal });
    } else if (count !== 1) {
      deny(res, 502);
      return;
    }
    line = value;
  }
  signal.throwIfAborted();
  if (count === 0) {
    deny(res, 502);
    return;
  }
  if (route === "events" && count === 2) res.end();
  else if (route === "page" || route === "script" || route === "worker") {
    if (line !== "ASSET " + Buffer.from(expected[route]).toString("base64")) {
      deny(res, 502);
      return;
    }
    res
      .writeHead(200, { "Content-Type": route === "page" ? "text/html; charset=utf-8" : "text/javascript" })
      .end(Buffer.from(line.slice(6), "base64"));
  } else if (route === "login" && line.startsWith("SESSION ") && hex.test(line.slice(8)))
    res.writeHead(204, { "X-Maestro-Web-Session": line.slice(8) }).end();
  else if (route === "sample" && line === 'JSON {"ok":true}')
    res.writeHead(200, { "Content-Type": "application/json" }).end(line.slice(5));
  else deny(res, 502);
}

export function gateway(source: Source, id?: string, observed?: Observed): Promise<LocalListener> {
  const handler: Parameters<typeof listenWorkbench>[0] = (req, res, site, signal) =>
    serve(req, res, site.id, site.port, source, signal, observed);
  return id === undefined ? listenWorkbench(handler) : bindLoopback(id, handler);
}
