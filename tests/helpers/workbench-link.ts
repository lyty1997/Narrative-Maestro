/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：用隔离回环流承载工作台真实协商、双向 HTTP 和浏览器请求，注入当轮设备归属。
 */
import { once } from "node:events";
import { connect, createServer, type Socket } from "node:net";
import { request, type IncomingMessage } from "node:http";
import { Duplex, Readable, Writable } from "node:stream";
import { WEB_OPEN } from "@narrative-maestro/shared";
import { listenWorkbench, type LocalSite } from "../../scripts/native/web-listener.ts";
import { negotiate, forwardRead, type WebLink } from "../../scripts/native/web-gateway.ts";
import {
  openWebChannel,
  type WebRoute,
  type WebBinding,
  type WebChannel
} from "../../apps/api/src/cli/web-channel.ts";
import { serveWebStreams } from "../../apps/api/src/cli/web-stream.ts";

interface Transport {
  site: LocalSite;
  channel: WebChannel;
  link: WebLink;
}

// 只替代 SSH 字节管道和浏览器对 *.localhost 的解析。保留两端的路由、Host、来源、
// HTTP/2 协商、受限头部、流取消和状态码核对。
export async function withWorkbenchLink(
  parts: WebRoute[],
  owner: () => WebBinding | undefined | Promise<WebBinding | undefined>,
  run: (transport: Transport) => Promise<void>
) {
  const life = new AbortController();
  const server = createServer();
  let link: WebLink | undefined,
    socket: Socket | undefined,
    peer: Socket | undefined,
    serving: Promise<void> | undefined;
  const site = await listenWorkbench(async (req, res, _site, signal) => {
    if (!link) throw Error();
    await forwardRead(link, req, res, signal);
  });
  try {
    const timeout = AbortSignal.timeout(5000);
    server.listen(0, "127.0.0.1");
    await once(server, "listening", { signal: timeout });
    const address = server.address();
    if (!address || typeof address === "string") throw Error();
    const connected = once(server, "connection", { signal: timeout });
    socket = connect(address.port, "127.0.0.1");
    const [remote] = (await connected) as [Socket];
    peer = remote;
    const io = Duplex.fromWeb({ readable: Readable.toWeb(socket), writable: Writable.toWeb(socket) });
    io.on("error", () => socket?.destroy());
    const opened = negotiate(io, site, timeout);
    void opened.catch(() => socket?.destroy());
    let raw = "";
    while (!raw.endsWith("\n")) {
      const part: unknown = peer.read();
      if (part === null) {
        if (peer.readableEnded || peer.destroyed) throw Error("工作台未完成协商");
        await once(peer, "readable", { signal: timeout });
        continue;
      }
      if (!Buffer.isBuffer(part) || raw.length + part.length > 4096) throw Error("工作台首帧无效");
      raw += part.toString("latin1");
    }
    if (!raw.startsWith(WEB_OPEN)) throw Error("工作台协商首帧不符");
    const channel = await openWebChannel(
      JSON.parse(raw.slice(WEB_OPEN.length)),
      life.signal,
      () => Promise.resolve(owner()),
      parts
    );
    serving = serveWebStreams(peer, channel);
    void serving.catch(() => socket?.destroy());
    link = await opened;
    await run({ link, site, channel });
  } finally {
    life.abort();
    link?.session.destroy();
    socket?.destroy();
    peer?.destroy();
    const ended = server.listening ? once(server, "close") : undefined;
    server.close();
    await Promise.all([ended, site.close(), serving]);
  }
}

export function loopbackFetch(site: LocalSite) {
  return async (path: string, init: RequestInit) => {
    if (init.credentials !== "omit" || init.redirect !== "error" || init.mode !== "same-origin")
      throw Error("请求不属于工作台");
    const headers = new Headers(init.headers);
    headers.set("host", new URL(site.origin).host);
    headers.set("sec-fetch-site", "same-origin");
    if (init.method !== "GET") headers.set("origin", site.origin);
    const body = init.body;
    if (body !== undefined && typeof body !== "string") throw Error("正文编码不符");
    if (body !== undefined) headers.set("content-length", String(Buffer.byteLength(body)));
    const req = request({
      host: "127.0.0.1",
      port: site.port,
      method: init.method,
      path,
      headers: Object.fromEntries(headers),
      signal: init.signal ?? undefined
    });
    const response = once(req, "response");
    req.end(body);
    const [res] = (await response) as [IncomingMessage];
    const pass = new Headers();
    for (const [k, v] of Object.entries(res.headers)) if (typeof v === "string") pass.set(k, v);
    if (!res.statusCode || res.headers["set-cookie"]) {
      res.destroy();
      throw Error("工作台响应状态或头部无效");
    }
    return new Response(Readable.toWeb(res) as ReadableStream<Uint8Array>, {
      status: res.statusCode,
      headers: pass
    });
  };
}
