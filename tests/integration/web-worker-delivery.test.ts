/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：以同一 Worker 的双页面请求对照身份核验、排队保存和核验后的再次保存。
 */
import { expect, it, vi } from "vitest";
import {
  AuthMeResponseSchema,
  createUuidV7,
  WEB_CSRF,
  WEB_LOGIN,
  WEB_LOGOUT,
  WEB_ME,
  WEB_REF
} from "@narrative-maestro/shared";
import { workbenchWorker, webAuthor } from "../helpers/workbench-worker.ts";

const meta = { request_id: createUuidV7(), trace_id: createUuidV7() };
const chapter = "/api/v1/chapters/01a00000-0000-7000-8000-000000000001";
type Reply = { status: number; text: string | ReadableStream<Uint8Array> } | null;
function exchange(page: MessageChannel, path: string, method = "GET", logoutEpoch?: string) {
  const { port1, port2 } = new MessageChannel();
  const response = new Promise<Reply>((resolve) => {
    port1.onmessage = (event: MessageEvent<Reply>) => {
      port1.close();
      resolve(event.data);
    };
  });
  page.port1.postMessage({ path, method, headers: {}, logoutEpoch }, [port2]);
  return {
    response,
    cancel: (signal: string) => {
      port1.postMessage(signal);
    }
  };
}

function close(...pages: MessageChannel[]) {
  for (const page of pages) {
    page.port1.close();
    page.port2.close();
  }
}

function signIn(path: string, init: RequestInit) {
  if (path === WEB_CSRF)
    return Response.json(
      { data: { csrf_token: "test" }, meta },
      { headers: new Headers(init.headers).has(WEB_REF) ? {} : { [WEB_REF]: "anon" } }
    );
  if (path === WEB_LOGIN)
    return Response.json(
      { data: { user_id: webAuthor.user.id }, meta },
      { headers: { [WEB_REF]: "active" } }
    );
  return undefined;
}

it("工作台读请求保留默认策略，所有写入只允许同源根引用", async () => {
  const requests: [string, RequestInit][] = [];
  const page = workbenchWorker((path, init) => {
    requests.push([path, init]);
    return Promise.resolve(signIn(path, init) ?? Response.json({ data: { ok: true }, meta }));
  })();
  const draft = chapter + "/draft";
  try {
    for (const [path, method] of [
      [WEB_LOGIN, "POST"],
      [draft, "GET"],
      [draft, "PATCH"],
      [WEB_LOGOUT, "POST"]
    ] as const) {
      const { response } = exchange(page, path, method, path === WEB_LOGOUT ? createUuidV7() : undefined);
      expect((await response)?.status).toBe(200);
    }
    expect(requests.map(([path]) => path)).toEqual([WEB_CSRF, WEB_LOGIN, draft, WEB_CSRF, draft, WEB_LOGOUT]);
    for (const [, init] of requests) {
      expect(init).toMatchObject({
        mode: "same-origin",
        credentials: "omit",
        redirect: "error",
        cache: "no-store"
      });
      const headers = new Headers(init.headers);
      expect(headers.has("origin") || headers.has("referer")).toBe(false);
      if (init.method === "GET") {
        expect(init.referrerPolicy).toBeUndefined();
        expect(init.referrer).toBeUndefined();
      } else {
        expect(init.referrerPolicy).toBe("same-origin");
        expect(init.referrer).toBe("/");
      }
    }
  } finally {
    close(page);
  }
});

it.each(["断网", "502", "超时", "失去原绑定", "刷新引用"] as const)(
  "退出遇到真实失联不向旧地址续发 %s",
  async (mode) => {
    let calls = 0;
    const open = workbenchWorker((path, init) => {
      if (mode === "刷新引用" && path === WEB_CSRF && new Headers(init.headers).has(WEB_REF))
        return Promise.resolve(
          Response.json({ data: { csrf_token: "x" } }, { headers: { [WEB_REF]: "new" } })
        );
      const auth = signIn(path, init);
      if (auth) return Promise.resolve(auth);
      calls++;
      if (mode === "断网") return Promise.reject(Error("offline"));
      if (mode === "超时")
        return new Promise<Response>((_, reject) => {
          init.signal?.addEventListener("abort", () => {
            reject(Error());
          });
        });
      return Promise.resolve(new Response(null, { status: 502 }));
    });
    const a = open(),
      b = open(),
      epoch = createUuidV7();
    const signals: unknown[] = [];
    for (const page of [a, b])
      page.port1.onmessage = (e) => {
        signals.push(e.data);
      };
    try {
      if (mode !== "失去原绑定") expect((await exchange(a, WEB_LOGIN, "POST").response)?.status).toBe(200);
      const pending = exchange(a, WEB_LOGOUT, "POST", epoch);
      if (mode === "超时") {
        await expect.poll(() => calls).toBe(1);
        pending.cancel("timeout");
      }
      expect(await pending.response).toBeNull();
      await expect.poll(() => signals).toEqual(["disconnected", "disconnected"]);
      expect(await exchange(b, WEB_LOGOUT, "POST", epoch).response).toBeNull();
      expect(calls).toBe(mode === "失去原绑定" || mode === "刷新引用" ? 0 : 1);
    } finally {
      close(a, b);
    }
  }
);

it.each(["退出缺少元数据", "退出多余字段", "退出内容类型", "登录缺少用户", "防伪多余字段"] as const)(
  "只采信页面能解析的认证结果 %s",
  async (mode) => {
    let calls = 0;
    const epoch = createUuidV7();
    const page = workbenchWorker((path, init) => {
      if (path === WEB_LOGOUT) {
        calls++;
        if (calls === 1) {
          if (mode === "退出缺少元数据") return Promise.resolve(Response.json({ data: { ok: true } }));
          if (mode === "退出多余字段")
            return Promise.resolve(Response.json({ data: { ok: true, extra: 1 }, meta }));
          return Promise.resolve(new Response(JSON.stringify({ data: { ok: true }, meta })));
        }
        return Promise.resolve(Response.json({ data: { ok: true }, meta }));
      }
      if (path === WEB_LOGIN && mode === "登录缺少用户")
        return Promise.resolve(Response.json({ data: {}, meta }, { headers: { [WEB_REF]: "active" } }));
      if (path === WEB_CSRF && mode === "防伪多余字段")
        return Promise.resolve(
          Response.json({ data: { csrf_token: "x", extra: 1 }, meta }, { headers: { [WEB_REF]: "anon" } })
        );
      return Promise.resolve(signIn(path, init) ?? Response.json({}));
    })();
    try {
      const login = await exchange(page, WEB_LOGIN, "POST").response;
      if (mode.startsWith("退出")) {
        expect(login?.status).toBe(200);
        expect(await exchange(page, WEB_LOGOUT, "POST", epoch).response).toBeNull();
        expect(await exchange(page, chapter + "/draft", "PATCH").response).toBeNull();
        for (let i = 0; i < 2; i++)
          expect((await exchange(page, WEB_LOGOUT, "POST", epoch).response)?.status).toBe(200);
        expect(calls).toBe(2);
      } else {
        expect(login).toBeNull();
        expect(await exchange(page, chapter + "/draft", "PATCH").response).toBeNull();
      }
    } finally {
      close(page);
    }
  }
);

it.each(["过期", "关闭核验页时过期", "关闭核验页时有效"] as const)(
  "登录核验属于全体页面 %s",
  async (mode) => {
    let released!: () => void;
    const gate = new Promise<void>((resolve) => {
      released = resolve;
    });
    let checks = 0,
      writes = 0;
    const open = workbenchWorker(async (path, init) => {
      const auth = signIn(path, init);
      if (auth) return auth;
      if (path === WEB_ME) {
        checks++;
        await gate;
        init.signal?.throwIfAborted();
        return mode === "关闭核验页时有效"
          ? Response.json({ data: webAuthor, meta })
          : Response.json({ error_code: "auth.session_expired", params: {}, ...meta }, { status: 401 });
      }
      writes++;
      return Response.json({});
    });
    const a = open(),
      b = open();
    const events: unknown[] = [];
    a.port1.onmessage = (e) => {
      events.push(e.data);
    };
    try {
      expect((await exchange(a, WEB_LOGIN, "POST").response)?.status).toBe(200);
      const cancelled = new Promise<void>((resolve) => {
        b.port2.addEventListener(
          "message",
          (e) => {
            e.ports[0]?.addEventListener(
              "message",
              () => {
                resolve();
              },
              { once: true }
            );
          },
          { once: true }
        );
      });
      const checking = exchange(b, WEB_ME);
      await expect.poll(() => checks).toBe(1);
      const queued = exchange(a, chapter + "/draft", "PATCH");
      if (mode !== "过期") checking.cancel("cancel");
      // 工作台收到两条消息后才放行 /me。关闭核验页不能释放负责其余页面的准入检查。
      await new Promise<void>((resolve) => {
        a.port2.addEventListener(
          "message",
          () => {
            resolve();
          },
          { once: true }
        );
      });
      if (mode !== "过期") await cancelled;
      released();
      await checking.response;
      await queued.response;
      await exchange(a, chapter + "/draft", "PATCH").response;
      expect(writes).toBe(mode === "关闭核验页时有效" ? 2 : 0);
      if (mode === "关闭核验页时有效") expect(events).toEqual([]);
      else {
        await expect.poll(() => events).toEqual(["session_expired"]);
        expect((await exchange(a, WEB_LOGIN, "POST").response)?.status).toBe(200);
      }
    } finally {
      released();
      close(a, b);
    }
  }
);

it("静态 Worker 与作者契约逐字段一致且拒绝同轮换人换空间", async () => {
  const missing = (["user", "tenant", "features"] as const).flatMap((group) =>
    Object.keys(webAuthor[group]).map((key) => ({
      ...webAuthor,
      [group]: { ...webAuthor[group], [key]: undefined }
    }))
  );
  for (const data of [
    webAuthor,
    ...missing,
    { ...webAuthor, user: { ...webAuthor.user, id: "invalid" } },
    { ...webAuthor, tenant: { ...webAuthor.tenant, role: "guest" } },
    { ...webAuthor, features: { ...webAuthor.features, graph_builder: 1 } },
    { ...webAuthor, user: { ...webAuthor.user, id: createUuidV7() } },
    { ...webAuthor, tenant: { ...webAuthor.tenant, id: createUuidV7() } }
  ]) {
    let first = true;
    const page = workbenchWorker((path, init) => {
      const auth = signIn(path, init);
      if (auth) return Promise.resolve(auth);
      const result = Response.json({ data: first ? webAuthor : data, meta });
      first = false;
      return Promise.resolve(result);
    })();
    try {
      expect((await exchange(page, WEB_LOGIN, "POST").response)?.status).toBe(200);
      expect((await exchange(page, WEB_ME).response)?.status).toBe(200);
      const parsed = AuthMeResponseSchema.safeParse(data);
      const accepted =
        parsed.success &&
        parsed.data.user.id === webAuthor.user.id &&
        parsed.data.tenant.id === webAuthor.tenant.id;
      expect(!!(await exchange(page, WEB_ME).response)).toBe(accepted);
    } finally {
      close(page);
    }
  }
});

it.each(["读流失败", "网关失联", "请求超时", "显式取消", "分享码失效", "生成争锁"] as const)(
  "两页与长流的交付边界 %s",
  async (mode) => {
    const lost = ["读流失败", "网关失联", "请求超时"].includes(mode);
    const calls: string[] = [];
    let stream: ReadableStreamDefaultController<Uint8Array> | undefined;
    let stopped = false;
    const open = workbenchWorker(async (path, init) => {
      calls.push(path);
      const auth = signIn(path, init);
      if (auth) return auth;
      if (path === WEB_ME) return Response.json({ data: webAuthor, meta });
      if (path.endsWith("/generate"))
        return new Response(
          new ReadableStream<Uint8Array>({
            start(c) {
              stream = c;
              c.enqueue(new Uint8Array([1]));
            },
            cancel() {
              stopped = true;
            }
          }),
          { headers: { "content-type": "text/event-stream" } }
        );
      if (mode === "请求超时" || mode === "显式取消") {
        const signal = init.signal;
        if (!signal) throw Error();
        return new Promise<Response>((_, reject) => {
          signal.addEventListener(
            "abort",
            () => {
              reject(Error("stopped"));
            },
            { once: true }
          );
        });
      }
      return Response.json({}, { status: mode === "分享码失效" ? 401 : mode === "生成争锁" ? 423 : 502 });
    });
    const a = open(),
      b = open();
    const events: unknown[] = [];
    for (const page of [a, b])
      page.port1.onmessage = (event) => {
        events.push(event.data);
      };
    try {
      expect((await exchange(a, WEB_LOGIN, "POST").response)?.status).toBe(200);
      expect((await exchange(b, WEB_ME).response)?.status).toBe(200);
      const result = await exchange(a, chapter + "/generate", "POST").response;
      if (!result || typeof result.text === "string") throw Error("没有流");
      const reader = result.text.getReader();
      expect((await reader.read()).done).toBe(false);
      const end = reader.read().then(
        () => false,
        () => true
      );
      if (mode === "读流失败") stream?.error(Error("offline"));
      else {
        const action = exchange(b, chapter + "/draft", "PATCH");
        if (mode === "请求超时" || mode === "显式取消") {
          await expect.poll(() => calls.at(-1)).toBe(chapter + "/draft");
          action.cancel(mode === "请求超时" ? "timeout" : "cancel");
        }
        const reply = await action.response;
        if (mode === "分享码失效" || mode === "生成争锁")
          expect(reply?.status).toBe(mode === "分享码失效" ? 401 : 423);
        else expect(reply).toBeNull();
      }
      if (lost) {
        await expect.poll(() => events).toEqual(["disconnected", "disconnected"]);
        expect(await end).toBe(true);
        if (mode !== "读流失败") expect(stopped).toBe(true);
        const n = calls.length;
        for (const [path, method] of [
          [WEB_ME, "GET"],
          [WEB_LOGIN, "POST"],
          [chapter + "/draft", "PATCH"]
        ] as const)
          expect(await exchange(a, path, method).response).toBeNull();
        expect(calls).toHaveLength(n);
      } else {
        await reader.cancel();
        await end;
        expect((await exchange(a, WEB_ME).response)?.status).toBe(200);
        expect(events).toEqual([]);
      }
    } finally {
      close(a, b);
    }
  }
);

it.each([
  "请求",
  "响应体",
  "网关",
  "JSON损坏",
  "缺少身份",
  "缺少元数据",
  "错误元数据",
  "额外外壳字段",
  "分页非法",
  "已失效",
  "登录有效"
] as const)("登录核验后检查排队及后续保存 %s", async (mode) => {
  const path = "/api/v1/chapters/01a00000-0000-7000-8000-000000000001/draft";
  const writes: string[] = [];
  let release: () => void = () => undefined;
  const paused = new Promise<void>((resolve) => {
    release = resolve;
  });
  let ready: () => void = () => undefined;
  const started = new Promise<void>((resolve) => {
    ready = resolve;
  });
  const open = workbenchWorker(async (p, init) => {
    const ref = new Headers(init.headers).get(WEB_REF);
    if (p === WEB_CSRF)
      return Response.json(
        { data: { csrf_token: "test" }, meta },
        { headers: ref ? {} : { [WEB_REF]: "anon" } }
      );
    if (p === WEB_LOGIN)
      return Response.json(
        { data: { user_id: webAuthor.user.id }, meta },
        { headers: { [WEB_REF]: "active" } }
      );
    if (p === WEB_ME) {
      ready();
      await paused;
      if (mode === "JSON损坏")
        return new Response('{"data":', { headers: { "content-type": "application/json" } });
      if (mode === "缺少身份") return Response.json({ data: {} });
      if (mode === "已失效")
        return Response.json({ error: { code: "auth.session_expired", params: {} } }, { status: 401 });
      if (mode === "缺少元数据") return Response.json({ data: webAuthor });
      if (mode === "错误元数据") return Response.json({ data: webAuthor, meta: { ...meta, trace_id: null } });
      if (mode === "额外外壳字段") return Response.json({ data: webAuthor, meta, other: true });
      if (mode === "分页非法") return Response.json({ data: webAuthor, meta, page: {} });
      if (mode === "登录有效") return Response.json({ data: webAuthor, meta });
      if (mode === "请求") throw new TypeError("offline");
      if (mode === "网关") return new Response(null, { status: 502 });
      return new Response(
        new ReadableStream({
          start(c) {
            c.error(new TypeError("offline"));
          }
        })
      );
    }
    writes.push(ref === "active" ? "沿用原登录" : "未带原登录");
    return Response.json({});
  });
  const a = open(),
    b = open();
  function call(page: MessageChannel, p: string, method: string) {
    const { port1, port2 } = new MessageChannel();
    return new Promise<unknown>((resolve) => {
      port1.onmessage = (e) => {
        port1.close();
        resolve(e.data);
      };
      page.port1.postMessage({ path: p, method, headers: {}, ...(method === "PATCH" && { body: "{}" }) }, [
        port2
      ]);
    });
  }
  try {
    expect(await call(a, WEB_LOGIN, "POST")).toMatchObject({ status: 200 });
    const checking = call(a, WEB_ME, "GET");
    await started;
    // 等 Worker 的接收端处理完消息，确保第一次保存确实排在登录核验之后。
    const admitted = new Promise<void>((resolve) => {
      b.port2.addEventListener(
        "message",
        () => {
          resolve();
        },
        { once: true }
      );
    });
    const queued = call(b, path, "PATCH");
    await admitted;
    release();
    await checking;
    const before = [...writes];
    const replies = [await queued, await call(b, path, "PATCH")];
    if (mode === "登录有效") {
      expect(writes).toEqual(["沿用原登录", "沿用原登录"]);
      return;
    }
    expect({ before, writes }).toEqual({ before: [], writes: [] });
    expect(replies).toEqual([null, null]);
  } finally {
    release();
    for (const page of [a, b]) {
      page.port1.close();
      page.port2.close();
    }
  }
});

it.each(["写超时", "读超时", "原生超时", "手动取消", "跨页到期"] as const)(
  "工作台真实桥接与业务截止 %s",
  async (mode) => {
    vi.resetModules();
    const { onWorkbenchDisconnect, workbenchFetch } = await import("../../apps/web/src/api/workbench.ts");
    const { subscribeAuthSessionExpired } = await import("../../apps/web/src/api/auth-session-events.ts");
    const { waitForWriteOperation } = await import("../../apps/web/src/api/operation-utils.ts");
    const { withQueryReadTimeout } = await import("../../apps/web/src/api/query-cache.ts");
    let start!: () => void, settle!: () => void;
    const started = new Promise<void>((resolve) => {
      start = resolve;
    });
    const settled = new Promise<void>((resolve) => {
      settle = resolve;
    });
    let sent = 0,
      disconnected = 0,
      expired = 0;
    const open = workbenchWorker((path, init) => {
      const auth = signIn(path, init);
      if (auth) return Promise.resolve(auth);
      if (path === WEB_ME) return Promise.resolve(Response.json({}, { status: 401 }));
      sent++;
      if (sent !== 1 || mode === "跨页到期") return Promise.resolve(Response.json({}));
      start();
      return new Promise<Response>((_, reject) => {
        init.signal?.addEventListener(
          "abort",
          () => {
            reject(new Error("中止"));
            settle();
          },
          { once: true }
        );
      });
    });
    const page = open();
    vi.stubGlobal("window", {
      location: { origin: "http://nm-" + "c".repeat(32) + ".localhost:12345" },
      isSecureContext: true
    });
    vi.stubGlobal(
      "SharedWorker",
      class extends EventTarget {
        port = page.port1;
      }
    );
    const detach = onWorkbenchDisconnect(() => {
      disconnected++;
    });
    const unsubscribe = subscribeAuthSessionExpired(() => {
      expired++;
      return Promise.resolve();
    });
    try {
      if (mode === "跨页到期") await workbenchFetch(WEB_ME, {});
      await workbenchFetch(WEB_LOGIN, { method: "POST" });
      if (mode === "跨页到期") {
        await workbenchFetch(WEB_ME, {});
        await workbenchFetch(WEB_ME, {});
        await vi.waitFor(() => {
          expect(expired).toBe(1);
        });
        await workbenchFetch(WEB_LOGIN, { method: "POST" });
      } else {
        const caller = new AbortController();
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
        const send = (signal: AbortSignal) =>
          workbenchFetch(chapter + "/draft", { method: mode === "读超时" ? "GET" : "PATCH", signal });
        const outcome = (
          mode === "读超时"
            ? withQueryReadTimeout(caller.signal, send)
            : waitForWriteOperation(send, caller.signal, () => undefined)
        ).catch((error: unknown) => error);
        await started;
        if (mode === "手动取消") caller.abort();
        else if (mode === "原生超时") caller.abort(new DOMException("deadline", "TimeoutError"));
        else vi.advanceTimersByTime(30000);
        vi.useRealTimers();
        await outcome;
        await settled;
      }
      const usable = mode === "手动取消" || mode === "跨页到期";
      const next = workbenchFetch(chapter + "/draft", { method: "PATCH" }).catch(() => undefined);
      expect((await next)?.ok === true).toBe(usable);
      await vi.waitFor(() => {
        expect(disconnected).toBe(usable ? 0 : 1);
      });
      expect(sent).toBe(mode === "手动取消" ? 2 : 1);
      expect(expired).toBe(mode === "跨页到期" ? 1 : 0);
    } finally {
      vi.useRealTimers();
      unsubscribe();
      detach();
      close(page);
      vi.unstubAllGlobals();
    }
  }
);
