/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：为每次工作台打开独占本机来源，按连接代次取消并排空在途请求。
 */

import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";

export interface LocalSite {
  readonly id: string;
  readonly port: number;
  readonly origin: string;
}
export interface LocalListener extends LocalSite {
  close(): Promise<void>;
}
type Serve = (
  req: IncomingMessage,
  res: ServerResponse,
  site: LocalSite,
  signal: AbortSignal
) => Promise<void>;

function localRequest(req: IncomingMessage, site: LocalSite): boolean {
  const h = req.headers;
  if (
    req.socket.remoteAddress !== "127.0.0.1" ||
    req.socket.localAddress !== "127.0.0.1" ||
    req.headersDistinct["host"]?.length !== 1 ||
    "http://" + (h.host ?? "") !== site.origin ||
    (req.method !== "GET" && h.origin !== site.origin) ||
    (h.origin !== undefined && h.origin !== site.origin) ||
    !req.url?.startsWith("/") ||
    req.url.startsWith("//") ||
    Object.keys(h).some(
      (k) =>
        k === "authorization" ||
        k === "proxy-authorization" ||
        k === "forwarded" ||
        k.startsWith("x-forwarded-") ||
        k === "upgrade" ||
        k === "expect"
    )
  )
    return false;
  const dest = h["sec-fetch-dest"];
  const source = h["sec-fetch-site"];
  return source === "same-origin" || (source === "none" && req.method === "GET" && dest === "document");
}

export function listenWorkbench(serve: Serve): Promise<LocalListener> {
  return bindLoopback(randomBytes(16).toString("hex"), serve);
}

// 下层只负责绑定。隔离试验复用标签核对不同端口，受管入口始终自己生成标签。
export async function bindLoopback(id: string, serve: Serve): Promise<LocalListener> {
  if (!/^[a-f0-9]{32}$/u.test(id)) throw Error("来源格式错误");
  const pending = new Set<Promise<void>>();
  const lifetime = new AbortController();
  const server = createServer(
    { maxHeaderSize: 8192, headersTimeout: 5000, requestTimeout: 10000 },
    (req, res) => {
      res.setHeader("Cache-Control", "no-store");
      res.setHeader("X-Content-Type-Options", "nosniff");
      res.setHeader("Referrer-Policy", "no-referrer");
      if (lifetime.signal.aborted || pending.size >= 8) {
        res.writeHead(503).end();
        return;
      }
      if (!localRequest(req, site)) {
        res.writeHead(403).end();
        return;
      }
      const request = new AbortController();
      const cancel = (): void => {
        request.abort();
      };
      res.once("close", cancel);
      const signal = AbortSignal.any([lifetime.signal, request.signal]);
      const current = site;
      const task = Promise.resolve()
        .then(async () => {
          signal.throwIfAborted();
          await serve(req, res, current, signal);
          if (!res.writableEnded) res.destroy();
        })
        .catch(() => {
          if (res.headersSent || signal.aborted) res.destroy();
          else res.writeHead(502).end();
        })
        .finally(() => {
          res.off("close", cancel);
          request.abort();
          pending.delete(task);
        });
      pending.add(task);
    }
  );
  server.maxConnections = 16;
  server.setTimeout(60000, (s) => s.destroy());
  server.listen({ host: "127.0.0.1", port: 0, exclusive: true });
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string" || address.address !== "127.0.0.1" || address.port < 1024) {
    server.close();
    throw Error("未绑定回环");
  }
  const site = Object.freeze({
    id,
    port: address.port,
    origin: "http://nm-" + id + ".localhost:" + String(address.port)
  });
  let closing: Promise<void> | undefined;
  async function drain(): Promise<void> {
    const closed = new Promise<void>((resolve) =>
      server.close(() => {
        resolve();
      })
    );
    server.closeAllConnections();
    await closed;
    await Promise.allSettled([...pending]);
  }
  return {
    ...site,
    close() {
      closing ??= Promise.resolve().then(drain);
      lifetime.abort();
      return closing;
    }
  };
}
