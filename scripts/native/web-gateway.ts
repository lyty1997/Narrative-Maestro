/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：在同一条已配对 SSH 字节流内开启工作台，回环只交付核验过的页面、资源与匿名 API。
 */

import { spawn } from "node:child_process";
import { once } from "node:events";
import { connect, constants, type ClientHttp2Session, type ClientHttp2Stream } from "node:http2";
import type { IncomingMessage, ServerResponse } from "node:http";
import { dirname } from "node:path";
import { Duplex, Readable, Writable } from "node:stream";
import type { IncomingHttpHeaders, IncomingHttpStatusHeader } from "node:http2";
import {
  CLI_REQUEST_MS,
  ERROR_HTTP_STATUS,
  WEB_AUTHORITY,
  WEB_CHANNEL,
  WEB_COMPLETE,
  WEB_COMPLETE_VALUE,
  WEB_DELIVERY,
  WEB_DELIVERY_VERSION,
  WEB_FIELDS,
  WEB_REF,
  WEB_LOGIN,
  WEB_CSRF,
  workbenchApi,
  responseFields,
  webLimit,
  writerStream,
  WEB_OPEN,
  WEB_STREAMS,
  UuidSchema,
  createUuidV7,
  workbenchMedia
} from "@narrative-maestro/shared";
import { readRegistration, requireCurrent, verifyFiles } from "./files.ts";
import { sharedDevice } from "./shared-device.ts";
import { connectionFiles, sshArgs, sshEnvironment, sshProgram } from "./ssh.ts";
import { listenWorkbench, type LocalSite, type LocalListener } from "./web-listener.ts";

export interface WebLink {
  readonly session: ClientHttp2Session;
  readonly channel: string;
}

export async function negotiate(socket: Duplex, site: LocalSite, signal: AbortSignal): Promise<WebLink> {
  signal.throwIfAborted();
  socket.write(
    WEB_OPEN +
      JSON.stringify({ operation_id: createUuidV7(), origin_id: site.id, local_port: site.port }) +
      "\n"
  );
  // 握手与 SETTINGS 可能在同一系统读取中交付，二进制尾部须原样保留。
  const length = Buffer.byteLength('{"channel_id":"' + "0".repeat(32) + '"}\n');
  let reply = "";
  while (reply.length < length) {
    const bytes: unknown = socket.read(length - reply.length);
    if (bytes === null) {
      if (socket.destroyed || socket.readableEnded) throw Error("写作机未启用工作台");
      await once(socket, "readable", { signal });
      continue;
    }
    if (!Buffer.isBuffer(bytes)) throw Error();
    reply += bytes.toString("latin1");
  }
  const channel = /^\{"channel_id":"([a-f0-9]{32})"\}\n$/u.exec(reply)?.[1];
  if (!channel) throw Error("工作台未接受此设备");
  const session = connect("http://" + WEB_AUTHORITY, {
    createConnection: () => socket,
    settings: { enablePush: false, maxConcurrentStreams: WEB_STREAMS, maxHeaderListSize: 8192 }
  });
  session.on("error", () => {
    session.destroy();
  });
  try {
    await once(session, "remoteSettings", { signal });
    return { session, channel };
  } catch {
    session.destroy();
    throw Error("工作台应用流未就绪");
  }
}

// 服务端最后一次核验失败时，已排队的数据仍可能先到，甚至读到 rstCode 0。
// 回执必须在这条流的唯一尾部中出现。普通响应头、其他流或业务 done 都不能代替。
function trackDelivery(stream: ClientHttp2Stream, request: AbortSignal) {
  const failed = new AbortController();
  const signal = AbortSignal.any([request, failed.signal]);
  let complete = false;
  const fail = (): void => {
    failed.abort();
    stream.destroy();
  };
  stream.on("error", fail);
  stream.once("aborted", fail);
  stream.setTimeout(CLI_REQUEST_MS, fail);
  stream.once("close", () => {
    if (!complete || stream.rstCode !== constants.NGHTTP2_NO_ERROR) failed.abort();
  });
  stream.on("headers", (headers) => {
    if (headers[WEB_COMPLETE] !== undefined || headers[WEB_DELIVERY] !== undefined) fail();
  });
  stream.on("trailers", (headers, flags, raw) => {
    if (
      complete ||
      !(flags & constants.NGHTTP2_FLAG_END_STREAM) ||
      raw.length !== 2 ||
      raw[0] !== WEB_COMPLETE ||
      raw[1] !== WEB_COMPLETE_VALUE ||
      headers[WEB_COMPLETE] !== WEB_COMPLETE_VALUE
    ) {
      fail();
      return;
    }
    complete = true;
  });
  return {
    signal,
    assertComplete(): void {
      signal.throwIfAborted();
      if (!complete || !stream.readableEnded || stream.aborted || stream.errored || stream.rstCode !== 0)
        throw Error("工作台交付未完成");
    }
  };
}

// 保留网关自身的 502。业务失败与原站共用同一映射，拒绝重定向和未知成功码。
const apiStatuses = new Set([
  200,
  201,
  502,
  ...Object.values(ERROR_HTTP_STATUS).filter((status) => status >= 400 && status <= 599)
]);
export async function forwardRead(
  link: WebLink,
  req: IncomingMessage,
  res: ServerResponse,
  signal: AbortSignal
) {
  const path = req.url ?? "";
  const media = workbenchMedia(path);
  const method = req.method ?? "";
  const write = method !== "GET";
  const api = media === "application/json";
  const size = Number(req.headers["content-length"] ?? "0");
  if (
    !media ||
    (api ? !workbenchApi(method, path) : write) ||
    req.headers["transfer-encoding"] !== undefined ||
    !Number.isSafeInteger(size) ||
    size < 0 ||
    size > (write ? webLimit(path) : 0) ||
    (size && req.headers["content-type"] !== "application/json") ||
    WEB_FIELDS.some((k) => (req.headersDistinct[k]?.length ?? 0) > (api ? 1 : 0))
  ) {
    res.writeHead(403).end();
    return;
  }
  signal.throwIfAborted();
  const trace = UuidSchema.safeParse(req.headers["x-trace-id"]);
  const pass: Record<string, string> = {};
  for (const k of WEB_FIELDS) if (typeof req.headers[k] === "string") pass[k] = req.headers[k];
  const parts: Buffer[] = [];
  if (write)
    for await (const chunk of req) {
      if (!Buffer.isBuffer(chunk)) throw Error();
      parts.push(chunk);
    }
  const bytes = Buffer.concat(parts);
  if (bytes.length !== size) throw Error();
  const stream = link.session.request(
    {
      ":method": method,
      ...pass,
      ":scheme": "http",
      ":authority": WEB_AUTHORITY,
      ":path": path,
      [WEB_CHANNEL]: link.channel,
      [WEB_DELIVERY]: WEB_DELIVERY_VERSION,
      "x-trace-id": trace.success ? trace.data : createUuidV7()
    },
    { endStream: !write, signal }
  );
  const delivery = trackDelivery(stream, signal);
  try {
    if (write) stream.end(bytes);
    const [h] = (await once(stream, "response", { signal: delivery.signal })) as [
      IncomingHttpHeaders & IncomingHttpStatusHeader
    ];
    delivery.signal.throwIfAborted();
    const status = h[":status"];
    if (
      h[WEB_COMPLETE] !== undefined ||
      h[WEB_DELIVERY] !== undefined ||
      !status ||
      (api ? !apiStatuses.has(status) : status !== 200) ||
      h["content-type"]?.split(";")[0] !==
        (status === 200 && writerStream(path) ? "text/event-stream" : media) ||
      (media === "text/html" && !h["content-security-policy"])
    )
      throw Error();
    // 非流式响应到首块才开始。空体缺回执时仍能返回通道错误，不能附上未确认的会话头。
    const start = (): void => {
      if (res.headersSent) return;
      if ((path === WEB_LOGIN || path === WEB_CSRF) && status === 200 && typeof h[WEB_REF] === "string")
        res.setHeader(WEB_REF, h[WEB_REF]);
      for (const [name, value] of Object.entries(responseFields(method, path, status, (k) => h[k])))
        res.setHeader(name, value);
      for (const name of ["content-type", "content-security-policy"]) {
        const value = h[name];
        if (typeof value === "string") res.setHeader(name, value);
      }
      res.setHeader("X-Frame-Options", "DENY");
      res.setHeader("Cross-Origin-Resource-Policy", "same-origin");
      res.writeHead(status);
    };
    if (status === 200 && writerStream(path)) {
      start();
      res.flushHeaders();
    }
    for await (const chunk of stream) {
      delivery.signal.throwIfAborted();
      if (!Buffer.isBuffer(chunk)) throw Error();
      start();
      if (!res.write(chunk)) await once(res, "drain", { signal: delivery.signal });
    }
    delivery.assertComplete();
    start();
    res.end();
  } finally {
    stream.destroy();
  }
}

export async function openWorkbench(root: string, onDisconnect?: () => void): Promise<LocalListener> {
  const row = readRegistration(root);
  if (!row || row.entry.target?.kind !== "ssh" || !sharedDevice(row)) throw Error("需要已配对的设备");
  verifyFiles(dirname(row.path), row.package);
  const target = row.entry.target;
  const cwd = connectionFiles(dirname(dirname(row.path)), target);
  let link: WebLink | undefined;
  const site = await listenWorkbench(async (req, res, _current, signal) => {
    if (!link) throw Error();
    requireCurrent(row);
    await forwardRead(link, req, res, signal);
  });
  const child = spawn(sshProgram(), sshArgs(target), {
    cwd,
    windowsHide: true,
    shell: false,
    env: sshEnvironment(),
    stdio: ["pipe", "pipe", "ignore"]
  });
  const socket = Duplex.fromWeb({
    readable: Readable.toWeb(child.stdout),
    writable: Writable.toWeb(child.stdin)
  });
  const ended = new Promise<void>((resolve) =>
    child.once("close", () => {
      resolve();
    })
  );
  const controller = new AbortController();
  let closing: Promise<void> | undefined;
  const close = () =>
    (closing ??= Promise.resolve().then(async () => {
      controller.abort();
      const done = site.close();
      link?.session.destroy();
      socket.destroy();
      if (child.exitCode === null && child.signalCode === null) child.kill();
      await Promise.all([done, ended]);
    }));
  const stop = () => {
    onDisconnect?.();
    void close().catch(() => {
      process.exitCode = 1;
    });
  };
  child.once("error", stop);
  child.once("close", stop);
  socket.on("error", stop);
  socket.once("close", stop);
  try {
    link = await negotiate(
      socket,
      site,
      AbortSignal.any([controller.signal, AbortSignal.timeout(CLI_REQUEST_MS)])
    );
    link.session.once("close", stop);
    controller.signal.throwIfAborted();
    requireCurrent(row);
    return { ...site, close };
  } catch (error) {
    await close();
    throw error;
  }
}
