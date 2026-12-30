/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：用独立的 HTTP/2 应答端核实本机网关对旧端、假回执和跨流串用的处理。
 */
import { once } from "node:events";
import {
  connect,
  constants,
  createServer,
  type ServerHttp2Session,
  type ServerHttp2Stream
} from "node:http2";
import { expect, it } from "vitest";
import { WEB_CSRF, WEB_LOGIN, WEB_ME, WEB_REF } from "@narrative-maestro/shared";
import { forwardRead } from "../../scripts/native/web-gateway.ts";
import { listenWorkbench, type LocalListener } from "../../scripts/native/web-listener.ts";
import { loopbackFetch } from "../helpers/workbench-link.ts";
import { CHAPTER, writerOperation } from "../helpers/writer-fixture.ts";
import { writerBytes, writerSuccess } from "../helpers/writer-stream.ts";

const version = "x-maestro-web-delivery";
const receipt = "x-maestro-web-complete";
const valid = { [receipt]: "1" };
const json = { "content-type": "application/json" };
const generate = "/api/v1/chapters/" + CHAPTER + "/generate";

async function withGateway(
  serve: (stream: ServerHttp2Stream, path: string, negotiated: boolean) => void,
  run: (
    read: (path: string, signal?: AbortSignal) => Promise<Response>,
    timeout: AbortSignal
  ) => Promise<void>
) {
  const timeout = AbortSignal.timeout(3500);
  const server = createServer();
  const sessions = new Set<ServerHttp2Session>();
  const active = new Set<ServerHttp2Stream>();
  const requests: string[] = [];
  const versions: string[][] = [];
  server.on("session", (s) => {
    sessions.add(s);
    s.on("error", () => {
      s.destroy();
    });
    s.on("close", () => {
      sessions.delete(s);
    });
    s.on("stream", (stream, h, _flags, raw) => {
      active.add(stream);
      stream.on("error", () => stream.destroy());
      stream.on("close", () => {
        active.delete(stream);
      });
      stream.resume();
      const path = h[":path"] ?? "";
      requests.push(path);
      versions.push(raw.filter((_, i) => i % 2 === 1 && (raw[i - 1] === version || raw[i - 1] === receipt)));
      serve(stream, path, h[version] !== undefined);
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening", { signal: timeout });
  const address = server.address();
  if (!address || typeof address === "string") throw Error();
  const session = connect("http://127.0.0.1:" + String(address.port));
  session.on("error", () => {
    session.destroy();
  });
  let site: LocalListener | undefined;
  const calls: string[] = [];
  try {
    await once(session, "remoteSettings", { signal: timeout });
    site = await listenWorkbench(async (req, res, _site, signal) => {
      await forwardRead({ session, channel: "a".repeat(32) }, req, res, signal);
    });
    const request = loopbackFetch(site);
    await run((path, signal = timeout) => {
      calls.push(path);
      const write = path === WEB_LOGIN || path === generate;
      // 浏览器提供的同名头不能影响内部协商，也不能替对端确认交付。
      return request(path, {
        method: write ? "POST" : "GET",
        credentials: "omit",
        redirect: "error",
        mode: "same-origin",
        signal,
        headers: {
          [version]: "browser",
          [receipt]: "1",
          ...(write && { "content-type": "application/json" })
        },
        ...(write && { body: "{}" })
      });
    }, timeout);
    expect(requests).toEqual(calls);
    expect(versions).toEqual(calls.map(() => ["trailers-v1"]));
    expect(timeout.aborted).toBe(false);
  } finally {
    const closed = once(server, "close");
    server.close();
    session.destroy();
    for (const s of sessions) s.destroy();
    await Promise.all([closed, site?.close()]);
  }
  expect(active.size).toBe(0);
}

it("新网关发送固定版本，旧端在业务前拒绝且不降级重试", async () => {
  let writes = 0;
  await withGateway(
    (stream, _path, negotiated) => {
      // 旧端清单没有交付版本头，收到即拒绝。与旧端协商 web.open 并不代表能执行业务。
      if (negotiated) stream.close(constants.NGHTTP2_CANCEL);
      else {
        writes++;
        stream.respond(json);
        stream.end("{}");
      }
    },
    async (read) => {
      const response = await read(WEB_LOGIN);
      expect([response.status, await response.text()]).toEqual([502, ""]);
      expect(response.headers.has(receipt)).toBe(false);
      expect(writes).toBe(0);
    }
  );
});

it.each(["未发送", "空尾部", "错误值", "不同字段", "重复", "额外字段", "普通头", "临时首部", "协商头"])(
  "空体响应拒绝%s，失败前不交付登录引用",
  async (kind) => {
    await withGateway(
      (stream) => {
        const tail = kind !== "未发送";
        if (kind === "临时首部") stream.additionalHeaders({ ":status": 103, ...valid });
        stream.respond(
          {
            ...json,
            [WEB_REF]: "synthetic",
            ...(kind === "普通头" && valid),
            ...(kind === "协商头" && { [version]: "trailers-v1" })
          },
          { waitForTrailers: tail }
        );
        if (tail)
          stream.once("wantTrailers", () => {
            if (stream.destroyed || stream.closed) return;
            if (kind === "空尾部") stream.sendTrailers({});
            else if (kind === "错误值") stream.sendTrailers({ [receipt]: "0" });
            else if (kind === "不同字段") stream.sendTrailers({ "x-other": "1" });
            else if (kind === "重复") stream.sendTrailers({ [receipt]: ["1", "1"] });
            else if (kind === "额外字段") stream.sendTrailers({ ...valid, "x-other": "1" });
            else stream.sendTrailers(valid);
          });
        stream.end();
      },
      async (read) => {
        const result = await read(WEB_CSRF);
        expect([result.status, await result.text()]).toEqual([502, ""]);
        for (const name of [WEB_REF, version, receipt, "trailer"])
          expect(result.headers.has(name)).toBe(false);
      }
    );
  }
);

it.each(["正常", "缺失", "重复", "错误", "重置", "浏览器取消"])(
  "同连接另一流已确认，Writer 两帧后%s仍须独立判断结束",
  async (kind) => {
    const bytes = writerBytes(...writerSuccess(writerOperation()));
    let finish: ServerHttp2Stream | undefined;
    await withGateway(
      (stream, path) => {
        if (path === generate) {
          stream.once("wantTrailers", () => {
            finish = stream;
          });
          stream.respond({ "content-type": "text/event-stream" }, { waitForTrailers: true });
          stream.end(bytes);
          return;
        }
        stream.once("wantTrailers", () => {
          stream.sendTrailers(valid);
        });
        stream.respond(json, { waitForTrailers: true });
        stream.end("{}");
      },
      async (read, timeout) => {
        const controller = new AbortController();
        const pending = await read(generate, AbortSignal.any([controller.signal, timeout]));
        expect(pending.status).toBe(200);
        const reader = pending.body?.getReader();
        if (!reader) throw Error();
        try {
          const parts: Uint8Array[] = [];
          let count = 0;
          while (count < bytes.length) {
            const next = await reader.read();
            if (next.done) throw Error("提前结束");
            parts.push(next.value);
            count += next.value.length;
          }
          expect(Buffer.concat(parts)).toEqual(Buffer.from(bytes));
          const other = await read(WEB_ME);
          expect([other.status, await other.text()]).toEqual([200, "{}"]);
          for (const r of [pending, other])
            for (const name of [version, receipt, "trailer"]) expect(r.headers.has(name)).toBe(false);
          if (!finish) throw Error("尚未请求尾部");
          if (kind === "正常") finish.sendTrailers(valid);
          else if (kind === "缺失") finish.sendTrailers({});
          else if (kind === "重复") finish.sendTrailers({ [receipt]: ["1", "1"] });
          else if (kind === "错误") finish.sendTrailers({ [receipt]: "0" });
          else if (kind === "重置") finish.close(constants.NGHTTP2_CANCEL);
          else {
            const closed = once(finish, "close", { signal: timeout });
            controller.abort();
            await closed;
          }
          if (kind === "正常") expect((await reader.read()).done).toBe(true);
          else await expect(reader.read()).rejects.toThrow();
        } finally {
          reader.releaseLock();
        }
      }
    );
  }
);
