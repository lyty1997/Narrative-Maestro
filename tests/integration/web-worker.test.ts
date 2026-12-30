/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：用两个独立页面端口验证登录轮换、授权前的防伪刷新、注销和受限请求。
 */

import { workbenchWorker, webAuthor } from "../helpers/workbench-worker.ts";
import { expect, it } from "vitest";
import { createUuidV7, WEB_CSRF, WEB_LOGIN, WEB_LOGOUT, WEB_ME, WEB_REF } from "@narrative-maestro/shared";

it("退出结果未知只允许原轮次继续，换页、重建 Worker 和再次登录都不能代办", async () => {
  const epoch = createUuidV7();
  let attempts = 0,
    logins = 0,
    anonymous = 0;
  const exits: string[] = [];
  const fetch = (path: string, init: RequestInit) => {
    const ref = new Headers(init.headers).get(WEB_REF);
    const answer = (data: object, next?: string, status = 200) =>
      Promise.resolve(
        Response.json(
          { data, meta: { request_id: createUuidV7(), trace_id: createUuidV7() } },
          { status, headers: next ? { [WEB_REF]: next } : {} }
        )
      );
    if (path === WEB_CSRF)
      return answer({ csrf_token: "proof" }, ref ? undefined : "anonymous" + String(++anonymous));
    if (path === WEB_LOGIN) {
      if (ref !== "anonymous" + String(anonymous) || anonymous <= attempts) throw Error();
      if (++attempts === 1) return answer({}, undefined, 429);
      return answer({ user_id: webAuthor.user.id }, "active" + String(++logins));
    }
    if (path === WEB_LOGOUT) {
      exits.push(ref ?? "");
      return answer({ ok: exits.length !== 1 });
    }
    if (path === WEB_ME) return answer(webAuthor, undefined, ref === "active2" ? 200 : 401);
    throw Error();
  };
  const open = workbenchWorker(fetch);
  const a = open(),
    b = open(),
    lost = workbenchWorker(fetch)();
  function call(page: MessageChannel, path: string, logoutEpoch?: string) {
    const { port1, port2 } = new MessageChannel();
    return new Promise<unknown>((resolve) => {
      port1.onmessage = (e) => {
        port1.close();
        resolve(e.data);
      };
      page.port1.postMessage({ path, method: path === WEB_ME ? "GET" : "POST", headers: {}, logoutEpoch }, [
        port2
      ]);
    });
  }
  try {
    expect(await call(a, WEB_LOGIN)).toMatchObject({ status: 429 });
    expect(await call(a, WEB_LOGIN)).toMatchObject({ status: 200 });
    expect(await call(b, WEB_LOGOUT)).toBeNull();
    // 原轮次收到业务结果未明，连接仍有效。失联与引用轮换单独验证。
    expect(await call(a, WEB_LOGOUT, epoch)).toBeNull();
    expect(exits).toEqual(["active1"]);
    expect(await call(b, WEB_LOGIN)).toBeNull();
    expect(await call(a, WEB_ME)).toBeNull();
    expect(await call(b, WEB_LOGOUT, createUuidV7())).toBeNull();
    expect(await call(lost, WEB_LOGOUT, epoch)).toBeNull();
    expect(await call(b, WEB_LOGOUT, epoch)).toMatchObject({ status: 200 });
    expect(await call(a, WEB_LOGOUT, epoch)).toMatchObject({ status: 200 });
    expect(await call(b, WEB_LOGIN)).toMatchObject({ status: 200 });
    expect(await call(a, WEB_LOGOUT, epoch)).toBeNull();
    expect(await call(b, WEB_ME)).toMatchObject({ status: 200 });
    expect(exits).toEqual(["active1", "active1"]);
    expect(attempts).toBe(3);
  } finally {
    for (const page of [a, b, lost]) {
      page.port1.close();
      page.port2.close();
    }
  }
});

it("同源页面复用 Worker 登录，窗口不接收会话引用，注销后不沿用旧引用", async () => {
  const requests: unknown[] = [];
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
    const data =
      path === WEB_CSRF
        ? { csrf_token: ref ? "rotated" : "first" }
        : path === WEB_LOGOUT
          ? { ok: true }
          : path === WEB_LOGIN
            ? { user_id: webAuthor.user.id }
            : path === WEB_ME && ref
              ? webAuthor
              : {};
    return Promise.resolve(
      Response.json(
        { data, meta: { request_id: createUuidV7(), trace_id: createUuidV7() } },
        { headers, status: path === WEB_ME && !ref ? 401 : 200 }
      )
    );
  };
  const open = workbenchWorker(fetch);
  const pages = [open(), open()];
  function call(page: number, path: string, method = "POST") {
    const { port1, port2 } = new MessageChannel();
    return new Promise<unknown>((resolve) => {
      port1.onmessage = (message) => {
        port1.close();
        resolve(message.data);
      };
      pages[page]?.port1.postMessage(
        { method, path, logoutEpoch: createUuidV7(), headers: { cookie: "ignored", [WEB_REF]: "ignored" } },
        [port2]
      );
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
    const eligibility = chapter + "/workbench?include_draft_eligibility=true";
    expect(await call(0, eligibility, "GET")).toMatchObject({ status: 200 });
    expect(await call(1, eligibility + "&include_adoptions=true", "GET")).toBeNull();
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
      [eligibility, "author", null, "omit", null],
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
