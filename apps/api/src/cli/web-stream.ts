/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：只在已核验公钥的固定连接内协商工作台，按流验证受管目标、请求和交付。
 */

import { randomUUID } from "node:crypto";
import { once } from "node:events";
import {
  constants,
  performServerHandshake,
  type IncomingHttpHeaders,
  type ServerHttp2Stream
} from "node:http2";
import type { Socket } from "node:net";
import { enrollment, transfer, type CliService } from "@narrative-maestro/core";
import { sharedEntries } from "@narrative-maestro/core/pairing/endpoint";
import {
  CLI_IDLE_MS,
  CLI_REQUEST_MS,
  WEB_AUTHORITY,
  WEB_CHANNEL,
  WEB_FIELDS,
  workbenchApi,
  webLimit,
  WEB_STREAMS,
  UuidSchema,
  workbenchMedia,
  type SshDevice
} from "@narrative-maestro/shared";
import { opening, openWebChannel, type WebChannel, type WebRoute } from "./web-channel.ts";

const instance = randomUUID();
const allowed = new Set([
  ":method",
  ":authority",
  ":scheme",
  ":path",
  WEB_CHANNEL,
  "x-trace-id",
  ...WEB_FIELDS
]);

async function deliver(stream: ServerHttp2Stream, h: IncomingHttpHeaders, c: WebChannel) {
  const path = h[":path"];
  const trace = UuidSchema.safeParse(h["x-trace-id"]);
  if (
    !path ||
    !workbenchMedia(path) ||
    (!workbenchApi(h[":method"] ?? "", path) &&
      (h[":method"] !== "GET" ||
        workbenchMedia(path) === "application/json" ||
        WEB_FIELDS.some((k) => h[k] !== undefined))) ||
    h[":scheme"] !== "http" ||
    h[":authority"] !== WEB_AUTHORITY ||
    h[WEB_CHANNEL] !== c.reply.channel_id ||
    Object.keys(h).some((k) => !allowed.has(k)) ||
    !trace.success
  )
    throw Error();
  const cancel = new AbortController();
  const stop = () => {
    cancel.abort();
  };
  stream.once("close", stop);
  stream.once("aborted", stop);
  stream.setTimeout(CLI_REQUEST_MS, () => {
    stream.close(constants.NGHTTP2_CANCEL);
  });
  const method = h[":method"] ?? "GET";
  const parts: Buffer[] = [];
  let count = 0;
  if (method !== "GET") {
    for await (const chunk of stream) {
      if (!Buffer.isBuffer(chunk) || (count += chunk.byteLength) > webLimit(path)) throw Error();
      parts.push(chunk);
    }
  } else stream.resume();
  if (stream.closed || stream.destroyed) return;
  await c.deliver(
    c.reply.channel_id,
    method,
    path,
    cancel.signal,
    async (chunk, signal) => {
      if (!stream.write(chunk)) await once(stream, "drain", { signal });
    },
    {
      trace: trace.data,
      input: { channel: c, method, path, headers: h, body: Buffer.concat(parts) },
      respond(status, headers) {
        stream.respond({ ":status": status, ...headers });
      }
    }
  );
  stream.end();
}

// 接管前已退出逐行迭代器。握手答复写完前不发送任何 HTTP/2 字节。
export async function serveWebStreams(socket: Socket, channel: WebChannel) {
  const tasks = new Set<Promise<void>>();
  const done = new Promise<void>((resolve) =>
    socket.once("close", () => {
      resolve();
    })
  );
  const stop = () => {
    socket.destroy();
  };
  channel.signal.addEventListener("abort", stop, { once: true });
  try {
    channel.signal.throwIfAborted();
    if (socket.destroyed) throw Error();
    await new Promise<void>((resolve, reject) =>
      socket.write(JSON.stringify(channel.reply) + "\n", (err) => {
        if (err) reject(err);
        else resolve();
      })
    );
    channel.signal.throwIfAborted();
    const session = performServerHandshake(socket, {
      settings: { maxConcurrentStreams: WEB_STREAMS, maxHeaderListSize: 8192 },
      maxHeaderListPairs: 12
    });
    session.on("error", stop);
    session.once("close", stop);
    session.setTimeout(CLI_IDLE_MS, stop);
    session.on("stream", (stream, h, flags) => {
      stream.on("error", () => {
        stream.close();
      });
      stream.once("trailers", () => {
        stream.close(constants.NGHTTP2_CANCEL);
      });
      if (
        (h[":method"] === "GET" && !(flags & constants.NGHTTP2_FLAG_END_STREAM)) ||
        tasks.size >= WEB_STREAMS
      ) {
        stream.close(constants.NGHTTP2_REFUSED_STREAM);
        return;
      }
      const task = deliver(stream, h, channel)
        .catch(() => {
          if (!stream.destroyed) stream.close(constants.NGHTTP2_CANCEL);
        })
        .finally(() => tasks.delete(task));
      tasks.add(task);
    });
    await done;
    session.destroy();
  } finally {
    channel.signal.removeEventListener("abort", stop);
    channel.close();
    await Promise.allSettled([...tasks]);
  }
}

export async function acceptWeb(
  socket: Socket,
  bytes: Buffer,
  service: CliService,
  lookup: () => SshDevice | undefined,
  routes: () => Promise<WebRoute[]>,
  ready: () => void
) {
  const input = transfer(bytes, opening).data;
  const connection = new AbortController();
  const disconnected = () => {
    connection.abort();
  };
  socket.once("close", disconnected);
  const generation = randomUUID();
  const original = lookup();
  if (!original || socket.destroyed) throw Error();
  const record = enrollment(original);
  if (!record || !sharedEntries(record.request.data)) throw Error();
  const match = JSON.stringify(original);
  const verify = async () => {
    if (JSON.stringify(lookup()) !== match) return;
    const actor = await service.pairing.webOwner(original.deviceId, original.fingerprint);
    if (!actor || JSON.stringify(lookup()) !== match) return;
    return {
      instance,
      generation,
      device: original.deviceId,
      fingerprint: original.fingerprint,
      account: actor.userId,
      tenant: actor.tenantId
    };
  };
  const channel = await openWebChannel(input, connection.signal, verify, await routes());
  ready();
  await serveWebStreams(socket, channel);
}
