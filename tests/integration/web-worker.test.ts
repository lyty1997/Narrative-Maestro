/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：用两个独立页面端口验证登录轮换、授权前的防伪刷新、注销和受限请求。
 */

import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { expect, it } from "vitest";
import {
  workbenchApi as allowed,
  writerStream,
  WEB_CSRF,
  WEB_LOGIN,
  WEB_LOGOUT,
  WEB_ME,
  WEB_REF
} from "@narrative-maestro/shared";

it("同源页面复用 Worker 登录，窗口不接收会话引用，注销后不沿用旧引用", async () => {
  const requests: unknown[] = [];
  const self: { onconnect?: (e: { ports: MessagePort[] }) => void } = {};
  const preview = "/api/v1/cli-pair-previews";
  const chapter = "/api/v1/chapters/01a00000-0000-7000-8000-000000000001";
  let output: ReadableStreamDefaultController<Uint8Array> | undefined;
  let stopped = false;
  let malformed = false;
  const fetch = (path: string, init: RequestInit) => {
    const h = new Headers(init.headers);
    const ref = h.get(WEB_REF);
    requests.push([path, ref, h.get("x-csrf-token"), init.credentials, h.get("cookie")]);
    if (path === chapter + "/generate") {
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          output = controller;
          controller.enqueue(new Uint8Array([1]));
        },
        cancel() {
          stopped = true;
        }
      });
      return Promise.resolve(new Response(stream, { headers: { "content-type": "text/event-stream" } }));
    }
    const headers = new Headers();
    if (path === WEB_CSRF && !ref) headers.set(WEB_REF, "anonymous");
    if (path === WEB_LOGIN) headers.set(WEB_REF, "author");
    if (malformed && path === WEB_CSRF) return Promise.resolve(Response.json({ data: {} }));
    const data = path === WEB_CSRF ? { csrf_token: ref ? "rotated" : "first" } : {};
    return Promise.resolve(Response.json({ data }, { headers, status: path === WEB_ME && !ref ? 401 : 200 }));
  };
  const source = readFileSync(new URL("../../apps/web/public/maestro-worker.js", import.meta.url), "utf8");
  runInNewContext(source.replace(/^import .*workbench-policy\.mjs";$/mu, ""), {
    self,
    Headers,
    AbortController,
    AbortSignal,
    fetch,
    allowed,
    writerStream
  });
  const pages = [new MessageChannel(), new MessageChannel()];
  for (const page of pages) self.onconnect?.({ ports: [page.port2] });
  function call(page: number, path: string, method = "POST") {
    const { port1, port2 } = new MessageChannel();
    return new Promise<unknown>((resolve) => {
      port1.onmessage = (message) => {
        port1.close();
        resolve(message.data);
      };
      pages[page]?.port1.postMessage({ method, path, headers: { cookie: "ignored", [WEB_REF]: "ignored" } }, [
        port2
      ]);
    });
  }
  try {
    expect(await call(0, WEB_LOGIN)).toMatchObject({
      status: 200,
      headers: { "content-type": "application/json" }
    });
    const me = await call(1, WEB_ME, "GET");
    expect(me).toMatchObject({ status: 200 });
    expect(JSON.stringify(me)).not.toContain("author");
    expect(await call(1, preview)).toMatchObject({ status: 200 });
    expect(await call(1, "/api/auth/dev-login")).toBeNull();
    expect(await call(1, "/api/v1/account/author-setup")).toBeNull();
    expect(await call(0, "/api/v1/account/author-setup", "GET")).toBeNull();
    const reply = (await call(1, chapter + "/generate")) as { text: ReadableStream<Uint8Array> };
    const reader = reply.text.getReader();
    expect((await reader.read()).value).toEqual(new Uint8Array([1]));
    expect(await call(0, chapter + "/draft", "PATCH")).toMatchObject({ status: 200 });
    output?.enqueue(new Uint8Array([2]));
    expect((await reader.read()).value).toEqual(new Uint8Array([2]));
    await reader.cancel();
    await expect.poll(() => stopped).toBe(true);
    expect(await call(0, WEB_LOGOUT)).toMatchObject({ status: 200 });
    expect(await call(1, WEB_ME, "GET")).toMatchObject({ status: 401 });
    malformed = true;
    expect(await call(0, WEB_LOGIN)).toBeNull();
    expect(requests).toEqual([
      [WEB_CSRF, null, null, "omit", null],
      [WEB_LOGIN, "anonymous", "first", "omit", null],
      [WEB_ME, "author", null, "omit", null],
      [WEB_CSRF, "author", null, "omit", null],
      [preview, "author", "rotated", "omit", null],
      [chapter + "/generate", "author", "rotated", "omit", null],
      [chapter + "/draft", "author", "rotated", "omit", null],
      [WEB_LOGOUT, "author", "rotated", "omit", null],
      [WEB_ME, null, null, "omit", null],
      [WEB_CSRF, null, null, "omit", null]
    ]);
  } finally {
    for (const page of pages) {
      page.port1.close();
      page.port2.close();
    }
  }
});
