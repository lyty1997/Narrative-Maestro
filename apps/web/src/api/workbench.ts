/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：本地工作台的同源 Worker 桥接，不导出认证引用。原站沿用浏览器 fetch。
 */

let worker: SharedWorker | undefined;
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
  const current = (worker ??= new SharedWorker("/maestro-worker.js", { name: "maestro", type: "module" }));
  const { port1, port2 } = new MessageChannel();
  const signal = AbortSignal.any([AbortSignal.timeout(30000), ...(init.signal ? [init.signal] : [])]);
  return new Promise<Response>((resolve, reject) => {
    const clean = () => {
      signal.removeEventListener("abort", fail);
      current.removeEventListener("error", fail);
      port1.close();
    };
    function fail() {
      port1.postMessage("cancel");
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
