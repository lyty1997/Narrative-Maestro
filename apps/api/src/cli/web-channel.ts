/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：将工作台流绑定到单次受信连接，只按发布清单调度并在交付前复核归属。
 */

import { addAbortListener } from "node:events";
import type { IncomingHttpHeaders } from "node:http2";
import { randomBytes } from "node:crypto";
import { z } from "zod";
import {
  CLI_REQUEST_MS,
  WEB_STREAMS,
  workbenchMedia,
  workbenchApi,
  writerStream,
  CliOperationIdSchema
} from "@narrative-maestro/shared";

export const opening = z.strictObject({
  operation_id: CliOperationIdSchema,
  origin_id: z.string().regex(/^[a-f0-9]{32}$/u),
  local_port: z.int().min(1024).max(65535)
});

// 只能由固定入口根据实际连接和活跃登记提供。没有归属的旧登记返回空。
export interface WebBinding {
  readonly instance: string;
  readonly device: string;
  readonly fingerprint: string;
  readonly account: string;
  readonly tenant: string;
  readonly generation: string;
}

export interface WebExchange {
  readonly trace: string;
  readonly binding?: WebBinding;
  /** 仅由本次 deliver 创建。鉴权通过后仍须逐段核实原登录，注销同时取消背压等待。 */
  readonly protect?: (lifetime: AbortSignal, verify: () => Promise<void>, current?: () => boolean) => void;
  readonly input?: {
    channel: WebChannel;
    method: string;
    path: string;
    headers: IncomingHttpHeaders;
    body: Buffer;
  };
  respond(status: number, headers: Readonly<Record<string, string>>): void;
}
export interface WebRoute {
  readonly method: "GET" | "POST" | "PATCH";
  readonly path: string;
  readonly stream: boolean;
  // 目标由服务端闭包持有。没有从请求拼装连接参数或透传请求头的入口。
  readonly read: (signal: AbortSignal, exchange?: WebExchange) => AsyncIterable<Uint8Array>;
}

const fields = ["instance", "device", "fingerprint", "account", "tenant", "generation"] as const;

function requireValid(valid: boolean): asserts valid {
  if (!valid) throw new Error("工作台通道不可用");
}

// 系统池的只读核验不一定响应取消。交付可以先结束，查询在实际结束前仍占用核验名额。
// 每个阶段限制未返回的查询数，再按 DeviceConnections 的 32 个连接封顶，避免断开重连不断积压。
const pendingChecks = new Set<Promise<unknown>>();
function verificationGuard(limit: number = WEB_STREAMS) {
  let pending = 0;
  return async function inspect<T>(signal: AbortSignal, read: (signal: AbortSignal) => Promise<T>) {
    signal.throwIfAborted();
    requireValid(pending < limit && pendingChecks.size < 32 * WEB_STREAMS);
    let stop: Disposable | undefined;
    const cancelled = new Promise<never>((_, reject) => {
      stop = addAbortListener(signal, () => {
        reject(new Error("工作台核验已取消"));
      });
    });
    const task = Promise.resolve().then(() => {
      signal.throwIfAborted();
      return read(signal);
    });
    pending++;
    pendingChecks.add(task);
    const settled = task.finally(() => {
      pendingChecks.delete(task);
      pending--;
    });
    try {
      const value = await Promise.race([settled, cancelled]);
      signal.throwIfAborted();
      return value;
    } finally {
      stop?.[Symbol.dispose]();
    }
  };
}

export interface WebChannel {
  readonly reply: Readonly<{ channel_id: string }>;
  readonly origin: string;
  readonly signal: AbortSignal;
  accepts(account: string, tenant: string, cancel?: AbortSignal): Promise<boolean>;
  admit<T>(cancel: AbortSignal, readSession: () => Promise<T>): Promise<T>;
  close(): void;
  deliver(
    channel: string,
    method: string,
    path: string,
    cancel: AbortSignal,
    write: (chunk: Uint8Array, signal: AbortSignal) => Promise<void>,
    exchange?: WebExchange,
    completion?: {
      wait(signal: AbortSignal): Promise<void>;
      complete(): void;
    }
  ): Promise<void>;
}

export async function openWebChannel(
  input: unknown,
  connection: AbortSignal,
  verify: (signal: AbortSignal) => Promise<WebBinding | undefined>,
  routes: readonly WebRoute[]
): Promise<WebChannel> {
  const parsed = opening.safeParse(input);
  requireValid(parsed.success);
  connection.throwIfAborted();
  const { origin_id, local_port } = parsed.data;
  const inspect = verificationGuard();
  // 允许一批已取消的登录查询在后台收尾，新一批仍可准入。不得用这份额度执行写入。
  const admission = verificationGuard(2 * WEB_STREAMS);
  const verified = await inspect(connection, verify);
  if (!verified) throw Error("工作台通道不可用");
  const owner = Object.freeze({ ...verified });
  connection.throwIfAborted();
  requireValid(fields.every((k) => !!owner[k].trim()));
  const channel_id = randomBytes(16).toString("hex");
  const allowed = new Map<string, WebRoute>();
  for (const route of routes) {
    const key = route.method + " " + route.path;
    const segments = route.path.split("/");
    requireValid(
      !allowed.has(key) &&
        !/^\/(?:admin|api\/(?:auth\/dev-login|cli|(?:v1\/)?(?:admin|cli-device-pairing|device-pairing)))(?:\/|$)/iu.test(
          route.path
        ) &&
        segments[0] === "" &&
        (route.path === "/" ||
          workbenchMedia(route.path) !== undefined ||
          segments.slice(1).every((s) => /^[a-zA-Z0-9_-]+(?:\.[a-zA-Z0-9_-]+)*$/u.test(s)))
    );
    allowed.set(key, { ...route });
  }
  const lifetime = new AbortController();
  const signal = AbortSignal.any([connection, lifetime.signal]);
  let active = 0,
    streaming = 0;
  async function identity(request: AbortSignal): Promise<void> {
    request.throwIfAborted();
    let valid = false;
    try {
      const current = await verify(request);
      valid = !!current && fields.every((k) => owner[k] === current[k]);
    } finally {
      if (!valid && !request.aborted) lifetime.abort();
    }
    request.throwIfAborted();
  }
  const check = (request: AbortSignal) => inspect(request, identity);
  return {
    reply: Object.freeze({ channel_id }),
    origin: "http://nm-" + origin_id + ".localhost:" + String(local_port),
    signal,
    async accepts(account, tenant, cancel = signal) {
      if (signal.aborted || cancel.aborted || owner.account !== account || owner.tenant !== tenant)
        return false;
      const request = AbortSignal.any([signal, cancel, AbortSignal.timeout(CLI_REQUEST_MS)]);
      await check(request);
      request.throwIfAborted();
      return true;
    },
    async admit(cancel, readSession) {
      const request = AbortSignal.any([signal, cancel]);
      const resolved = await admission(request, readSession);
      await check(request);
      request.throwIfAborted();
      return resolved;
    },
    close() {
      lifetime.abort();
    },
    async deliver(channel, method, path, cancel, write, exchange, completion) {
      const route =
        allowed.get(method + " " + path) ??
        (workbenchApi(method, path) ? allowed.get(method + " /web-api") : undefined);
      const long = route?.stream === true || writerStream(path);
      // 长流不能耗尽短请求的槽位。一次只拉一块，等待下游完成后再读。
      requireValid(
        channel === channel_id &&
          !!route &&
          method === route.method &&
          (path === route.path ||
            (route.path === "/web-api" &&
              exchange?.input?.path === path &&
              exchange.input.method === method)) &&
          active < WEB_STREAMS &&
          (!long || streaming < 4)
      );
      const finished = new AbortController();
      const request = AbortSignal.any([signal, cancel, finished.signal]);
      const idle = setTimeout(() => {
        finished.abort();
      }, CLI_REQUEST_MS);
      active++;
      if (long) streaming++;
      try {
        await check(request);
        request.throwIfAborted();
        let response: Parameters<WebExchange["respond"]> | undefined;
        let delivery = request;
        let checkSession: (() => Promise<void>) | undefined;
        let current: (() => boolean) | undefined;
        const meta = exchange && {
          ...exchange,
          binding: owner,
          trace: exchange.trace,
          protect(lifetime: AbortSignal, verifySession: () => Promise<void>, checkDeadline?: () => boolean) {
            requireValid(!response && !checkSession);
            delivery = AbortSignal.any([request, lifetime]);
            checkSession = verifySession;
            current = checkDeadline;
          },
          respond(...args: Parameters<WebExchange["respond"]>) {
            requireValid(!response);
            response = args;
          }
        };
        let sent = false;
        // 写出前才确认登录。不能在路由开始、设备查询或上一段背压等待之前预支本次权限。
        const publish = async (send?: () => void | Promise<void>) => {
          await check(delivery);
          if (checkSession) {
            await inspect(delivery, checkSession);
            // 登录查询等待期间设备可能已移除或换绑，正文、响应头和尾部都不能复用旧归属。
            await check(delivery);
            // 最后一次异步等待也可能跨过登录截止点。同步检查后直接交付，不再让出执行权。
            if (current) requireValid(current());
          }
          delivery.throwIfAborted();
          if (exchange && !sent) {
            requireValid(!!response);
            exchange.respond(...response);
            if (current) requireValid(current());
          }
          delivery.throwIfAborted();
          return send?.();
        };
        for await (const chunk of route.read(request, meta)) {
          requireValid(chunk.byteLength > 0 && chunk.byteLength <= 65536);
          await publish(() => write(chunk, delivery));
          sent = true;
          delivery.throwIfAborted();
          idle.refresh();
        }
        // 空体也先核验并发送响应头。窗口可能长时间为零，等待尾部时仍持有
        // 本次交付的租期、登录保护和并发名额，不能沿用写入最后一块前的判断。
        if (completion) {
          if (!sent) {
            await publish();
            sent = true;
          }
          delivery.throwIfAborted();
          await completion.wait(delivery);
        }
        await publish(() => completion?.complete());
      } finally {
        clearTimeout(idle);
        finished.abort();
        active--;
        if (long) streaming--;
      }
    }
  };
}
