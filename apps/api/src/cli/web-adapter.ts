/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：写作机内部保管登录与防伪 Cookie，只经当前连接将轮换后的引用交给同源 Worker。
 */

import {
  WEB_CSRF,
  WEB_LOGIN,
  WEB_LOGOUT,
  WEB_REF,
  writerStream,
  responseFields
} from "@narrative-maestro/shared";
import type { AppConfig } from "../config/env.ts";
import { AppError } from "../lib/app-error.ts";
import type { WebBinding, WebRoute, WebChannel } from "./web-channel.ts";
import { WebContexts } from "./web-contexts.ts";
import type { WorkbenchApi } from "./web-resources.ts";

type VerifyAuthor = (
  token: string,
  owner: WebBinding
) => Promise<{ readonly webSessionCurrent?: () => boolean }>;
interface BrowserRequest {
  readonly binding: WebBinding;
  readonly channel: WebChannel;
  invalidCsrf?: boolean;
  verify?: VerifyAuthor;
}
const requests = new WeakMap<Request, BrowserRequest>();
export function browserBinding(req: Request, verify?: VerifyAuthor) {
  const context = requests.get(req);
  if (context && verify) context.verify = verify;
  if (context?.invalidCsrf) throw new AppError("auth.csrf_invalid");
  return context?.binding;
}

// 只有入口建立的同一个 Request 可以借用这条通道的只读核验额度。
export function admitWebRequest<T>(req: Request, binding: WebBinding, read: () => Promise<T>) {
  const context = requests.get(req);
  if (context?.binding !== binding) throw new AppError("auth.session_expired");
  return context.channel.admit(req.signal, read);
}

const contexts = new WeakMap<WebChannel, WebContexts>();
function cookie(res: Response, key: string) {
  for (const pair of res.headers.getSetCookie()) {
    const part = pair.split(";")[0];
    if (part?.startsWith(key + "=")) {
      const value = part.slice(key.length + 1);
      if (/^[a-zA-Z0-9_.-]{32,128}$/u.test(value)) return value;
    }
  }
  throw Error("缺少上游登录信息");
}
export function authorRoute(
  method: "GET" | "POST" | "PATCH",
  api: WorkbenchApi,
  config: AppConfig["session"]
): WebRoute {
  return {
    method,
    path: "/web-api",
    stream: false,
    async *read(signal, exchange) {
      if (!exchange?.input || !exchange.binding) throw Error();
      const binding = exchange.binding;
      const { headers: h, channel, path, body } = exchange.input;
      const context: BrowserRequest = { binding, channel };
      const { origin } = channel;
      const store = contexts.get(channel) ?? new WebContexts(channel);
      contexts.set(channel, store);
      const ref = h[WEB_REF] ?? "",
        csrf = h["x-csrf-token"] ?? "";
      if (typeof ref !== "string" || typeof csrf !== "string") throw Error();
      const active = store.read(origin, ref);
      const headers = new Headers({
        "x-trace-id": exchange.trace,
        "sec-fetch-site": "same-origin",
        origin: "http://127.0.0.1"
      });
      for (const key of ["x-maestro-version", "idempotency-key", "x-csrf-token"]) {
        const value = h[key];
        if (typeof value === "string") headers.set(key, value);
      }
      if (writerStream(path)) headers.set("accept", "text/event-stream");
      if (body.length) headers.set("content-type", "application/json");
      // 防伪失败只进入统一错误管线，不把提交内容交给业务路由。
      const call = async (rejectCsrf = false) => {
        const req = new Request("http://127.0.0.1" + path, {
          method,
          headers,
          signal: active ? AbortSignal.any([signal, active.signal]) : signal,
          ...(!rejectCsrf && body.length ? { body: new Uint8Array(body) } : {})
        });
        context.invalidCsrf = rejectCsrf;
        requests.set(req, context);
        return api(req);
      };
      const reply: Record<string, string> = { "content-type": "application/json" };
      let result: Response | undefined;
      if (path === WEB_LOGIN) {
        if (active) {
          headers.set("cookie", config.cookieName + "=" + active.session);
          result = await call();
        } else {
          const attempt: { response?: Response } = {};
          const auth = await store
            .login(
              origin,
              ref,
              csrf,
              async () => {
                const r = await call();
                attempt.response = r;
                if (!r.ok) return;
                return {
                  account: binding.account,
                  tenant: binding.tenant,
                  session: cookie(r, config.cookieName),
                  csrf: cookie(r, config.csrfCookieName)
                };
              },
              signal
            )
            .catch(async (error: unknown) => {
              await attempt.response?.body?.cancel().catch(() => undefined);
              throw error;
            });
          result = attempt.response;
          if (auth) reply[WEB_REF] = auth.reference;
          else if (!result) result = await call(true);
          else if (result.ok) {
            await result.body?.cancel();
            throw Error("登录上下文已失效");
          }
        }
      } else {
        // 普通原站允许匿名幂等注销。跨机只有原登录或已确认的同一次注销可以成功。
        if (path === WEB_LOGOUT && !active && !store.confirmedLogout(origin, ref, csrf)) {
          result = await call(true);
        } else if (active && method !== "GET" && !store.write(origin, ref, csrf)) {
          result = await call(true);
        } else if (active) {
          headers.set(
            "cookie",
            config.cookieName + "=" + active.session + "; " + config.csrfCookieName + "=" + active.csrf
          );
        }
        result ??= await call();
        if (path === WEB_CSRF && result.ok && !active) {
          const first = store.start(origin, cookie(result, config.csrfCookieName));
          if (!first) throw Error("请重新打开工作台");
          reply[WEB_REF] = first.reference;
        }
        if (
          path === WEB_LOGOUT &&
          result.ok &&
          active &&
          !store.logout(origin, ref, csrf) &&
          !store.confirmedLogout(origin, ref, csrf)
        ) {
          await result.body?.cancel();
          throw Error("无法确认原登录注销");
        }
      }
      if (!result) throw Error();
      if (writerStream(path) && result.ok) reply["content-type"] = "text/event-stream";
      if (result.headers.get("content-type")?.split(";")[0] !== reply["content-type"]) {
        await result.body?.cancel();
        throw Error();
      }
      const responseHeaders = result.headers;
      Object.assign(
        reply,
        responseFields(method, path, result.status, (k) => responseHeaders.get(k))
      );
      // 401 需要原样交给浏览器清理登录。注销和登录轮换独立于业务响应的交付。
      if (active && path.startsWith("/api/v1/") && result.status !== 401) {
        if (!exchange.protect) {
          await result.body?.cancel();
          throw Error("工作台无法核实登录");
        }
        let current: (() => boolean) | undefined;
        exchange.protect(
          active.signal,
          async () => {
            if (!context.verify) throw Error("工作台无法核实登录");
            const session = await context.verify(active.session, binding);
            if (!session.webSessionCurrent) throw Error("工作台无法核实登录期限");
            current = session.webSessionCurrent;
          },
          () => current?.() === true
        );
      }
      exchange.respond(result.status, reply);
      if (!result.body) throw Error();
      const reader = result.body.getReader();
      // Writer 可能停在等待下一条事件。关闭通道或退出登录时立即停止上游读取。
      const lifetime = active && path !== WEB_LOGOUT ? AbortSignal.any([signal, active.signal]) : signal;
      const cancel = () => {
        void reader.cancel().catch(() => undefined);
      };
      lifetime.addEventListener("abort", cancel, { once: true });
      try {
        for (;;) {
          lifetime.throwIfAborted();
          const { done, value } = await reader.read();
          lifetime.throwIfAborted();
          if (done) break;
          for (let i = 0; i < value.length; i += 65536) {
            if (active && path !== WEB_LOGOUT) active.signal.throwIfAborted();
            yield value.subarray(i, i + 65536);
          }
        }
      } finally {
        lifetime.removeEventListener("abort", cancel);
        await reader.cancel().catch(() => undefined);
        reader.releaseLock();
      }
    }
  };
}
