/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：本地工作台的同源 Worker 桥接，不导出认证引用。原站沿用浏览器 fetch。
 */

import { isRequestTimeout } from "./request-timeout.ts";
import { publishAuthSessionExpired } from "./auth-session-events.ts";

let worker: SharedWorker | undefined;
export class WorkbenchDisconnectedError extends Error {
  constructor() {
    super(
      "工作台连接已中断，无法确认最后的修改是否已保存。请从托盘选择「重开工作台」，核对登录、版本和操作结果。若正在退出，请核实作品授权是否已收回。"
    );
  }
}
const listeners = new Set<() => void>();
let disconnected = false;
function disconnect() {
  if (disconnected) return;
  disconnected = true;
  for (const listener of listeners) listener();
}
export function onWorkbenchDisconnect(listener: () => void) {
  if (!isWorkbench()) return () => undefined;
  listeners.add(listener);
  if (disconnected) listener();
  return () => {
    listeners.delete(listener);
  };
}
function sharedWorker() {
  if (disconnected) throw new WorkbenchDisconnectedError();
  if (!worker) {
    worker = new SharedWorker("/maestro-worker.js", { name: "maestro", type: "module" });
    worker.addEventListener("error", disconnect);
    worker.port.onmessage = (event: MessageEvent<unknown>) => {
      if (event.data === "disconnected") disconnect();
      if (event.data === "session_expired")
        void publishAuthSessionExpired(new Error("工作台登录已过期")).catch(disconnect);
    };
  }
  return worker;
}
export function isWorkbench() {
  return (
    typeof window !== "undefined" && /^http:\/\/nm-[a-f0-9]{32}\.localhost:\d+$/u.test(window.location.origin)
  );
}
export async function workbenchFetch(
  path: string,
  init: RequestInit,
  logoutEpoch?: string
): Promise<Response> {
  if (!isWorkbench()) return globalThis.fetch(path, init);
  if (typeof SharedWorker === "undefined" || !window.isSecureContext)
    throw new TypeError("当前浏览器不支持工作台");
  const current = sharedWorker();
  const { port1, port2 } = new MessageChannel();
  const deadline = AbortSignal.timeout(30000);
  const signal = AbortSignal.any([deadline, ...(init.signal ? [init.signal] : [])]);
  return new Promise<Response>((resolve, reject) => {
    const clean = () => {
      signal.removeEventListener("abort", fail);
      current.removeEventListener("error", fail);
      port1.close();
    };
    function fail() {
      port1.postMessage(isRequestTimeout(signal.reason) ? "timeout" : "cancel");
      clean();
      reject(new TypeError("工作台请求未完成"));
    }
    if (signal.aborted) {
      fail();
      return;
    }
    signal.addEventListener("abort", fail, { once: true });
    current.addEventListener("error", fail, { once: true });
    port1.onmessage = (
      e: MessageEvent<{
        status: number;
        headers: Record<string, string>;
        text: string | ReadableStream<Uint8Array>;
      } | null>
    ) => {
      if (!e.data) {
        fail();
        return;
      }
      clean();
      const { text, headers, status } = e.data;
      if (typeof text === "string" || !init.signal) {
        resolve(new Response(text, { headers, status }));
        return;
      }
      // 握手后由调用者和流自己的取消控制寿命，长文生成不沿用短请求的 30 秒超时。
      const bridge = new TransformStream<Uint8Array, Uint8Array>();
      void text.pipeTo(bridge.writable, { signal: init.signal }).catch(() => undefined);
      resolve(new Response(bridge.readable, { headers, status }));
    };
    current.port.postMessage(
      {
        path,
        method: init.method ?? "GET",
        headers: Object.fromEntries(new Headers(init.headers)),
        body: init.body,
        // 仅在同源页面和 Worker 间核对本次退出，绝不向 HTTP 或 SSH 增加凭据或请求头。
        ...(logoutEpoch && { logoutEpoch })
      },
      [port2]
    );
  });
}
