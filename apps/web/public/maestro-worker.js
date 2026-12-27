/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：仅在当前本机来源内复用认证。引用不交给窗口，变更串行执行，失败后禁止重放。
 */

// 同源入口仅映射这个固定的浏览器模块，路径由浏览器相对于站点根目录解析。
import { workbenchApi as allowed, writerStream } from "../../../packages/shared/src/workbench-policy.mjs";
let session = new AbortController();
const header = "X-Maestro-Web-Session";
const csrfPath = "/api/auth/csrf";
const login = "/api/auth/login";
const logout = "/api/auth/logout";
let ref = "",
  csrf = "",
  queue = Promise.resolve();
function clear() {
  session.abort();
  session = new AbortController();
  ref = "";
  csrf = "";
}
/**
 * @typedef {{ path:string, method:string, headers:Record<string,string>, body?:string }} WorkbenchRequest
 * @param {WorkbenchRequest} job
 * @param {AbortSignal} signal
 * @returns {Promise<{status:number, headers:Record<string,string>, text:string|ReadableStream<Uint8Array>}>}
 */
async function perform({ path, method, headers, body }, signal) {
  if (!allowed(method, path)) throw Error();
  if (method !== "GET" && !csrf) {
    const response = await perform({ path: csrfPath, method: "GET", headers: {} }, signal);
    if (response.status !== 200 || !csrf) throw Error();
  }
  const h = new Headers();
  for (const name of ["x-trace-id", "idempotency-key", "x-maestro-version"])
    if (headers[name]) h.set(name, headers[name]);
  if (writerStream(path)) h.set("Accept", "text/event-stream");
  if (ref) h.set(header, ref);
  if (method !== "GET") h.set("X-CSRF-Token", csrf);
  if (body !== undefined) h.set("Content-Type", "application/json");
  const result = await fetch(path, {
    method,
    headers: h,
    ...(body === undefined ? {} : { body }),
    mode: "same-origin",
    credentials: "omit",
    redirect: "error",
    cache: "no-store",
    signal: AbortSignal.any([signal, session.signal])
  });
  const stream = writerStream(path) && result.ok;
  if (stream && (!result.body || result.headers.get("content-type")?.split(";")[0] !== "text/event-stream")) {
    await result.body?.cancel();
    throw Error();
  }
  const text = stream && result.body ? result.body : await result.text();
  if (result.status === 401) clear();
  if (result.ok && (path === csrfPath || path === login)) {
    const rotated = result.headers.get(header);
    if (rotated) ref = rotated;
    if (!ref || (path === login && !rotated)) throw Error();
    csrf = "";
    if (path === csrfPath) {
      /** @type {unknown} */
      const envelope = typeof text === "string" ? JSON.parse(text) : null;
      if (!envelope || typeof envelope !== "object" || !("data" in envelope)) throw Error();
      const data = envelope.data;
      if (!data || typeof data !== "object" || !("csrf_token" in data) || typeof data.csrf_token !== "string")
        throw Error();
      csrf = data.csrf_token;
    }
  }
  if (path === logout && result.ok) clear();
  /** @type {Record<string,string>} */
  const fields = {};
  for (const name of ["content-type", "x-request-id", "x-trace-id", "retry-after", "cache-control"]) {
    const value = result.headers.get(name);
    if (value) fields[name] = value;
  }
  return { status: result.status, headers: fields, text };
}
/** @type {typeof self & {onconnect:(event:MessageEvent)=>void}} */ (self).onconnect = (event) => {
  const port = /** @type {MessagePort} */ (event.ports[0]);
  /** @param {MessageEvent<WorkbenchRequest>} message */
  port.onmessage = (message) => {
    const job = message.data;
    const reply = /** @type {MessagePort} */ (message.ports[0]);
    const stop = new AbortController();
    reply.onmessage = () => {
      stop.abort();
    };
    queue = queue.then(async () => {
      try {
        stop.signal.throwIfAborted();
        const result = await perform(job, stop.signal);
        if (typeof result.text === "string") reply.postMessage(result);
        else reply.postMessage(result, [result.text]);
      } catch {
        if (job.path === login || job.path === logout) clear();
        reply.postMessage(null);
      } finally {
        reply.close();
      }
    });
  };
};
