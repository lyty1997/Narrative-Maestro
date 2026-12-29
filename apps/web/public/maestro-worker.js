/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：同源复用认证，引用不交给窗口。变更串行执行，未确认的注销只允许同轮续办。
 */

// 同源入口仅映射这个固定的浏览器模块，路径由浏览器相对于站点根目录解析。
import { workbenchApi as allowed, writerStream } from "../../../packages/shared/src/workbench-policy.mjs";
let session = new AbortController();
const header = "X-Maestro-Web-Session";
const csrfPath = "/api/auth/csrf";
const login = "/api/auth/login";
const logout = "/api/auth/logout";
const me = "/api/v1/auth/me";
let ref = "",
  csrf = "",
  signedIn = false,
  queue = Promise.resolve();
/** @type {string | undefined} */
let leaving;
/** @type {{ epoch:string, response:WorkbenchReply } | undefined} */
let confirmed;
function retireStreams() {
  session.abort();
  session = new AbortController();
}
function clear() {
  retireStreams();
  ref = "";
  csrf = "";
  signedIn = false;
}
/**
 * @typedef {{ path:string, method:string, headers:Record<string,string>, body?:string, logoutEpoch?:string }} WorkbenchRequest
 * @typedef {{status:number, headers:Record<string,string>, text:string|ReadableStream<Uint8Array>}} WorkbenchReply
 * @param {WorkbenchRequest} job
 * @param {AbortSignal} signal
 * @returns {Promise<WorkbenchReply>}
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
  // 业务的 401 还可能是作品分享码失效。只有 /me 能对账原登录，登录失败则匿名引用已被消费。
  if ((path === me && result.status === 401) || (path === login && !signedIn && !result.ok)) clear();
  if (result.ok && (path === csrfPath || path === login)) {
    const rotated = result.headers.get(header);
    // 已登录的防伪刷新只可能复用原引用，不能把新匿名上下文当作原登录继续提交。
    if (signedIn && rotated) throw Error();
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
    } else {
      retireStreams();
      signedIn = true;
    }
  }
  /** @type {Record<string,string>} */
  const fields = {};
  for (const name of ["content-type", "x-request-id", "x-trace-id", "retry-after", "cache-control"]) {
    const value = result.headers.get(name);
    if (value) fields[name] = value;
  }
  return { status: result.status, headers: fields, text };
}
/**
 * 退出不确定期间只允许原认证轮次继续退出。引用只能在 Worker 中使用。
 * 服务器回执已到而页面没收到，或后续 /me 断线时，可以把已确认的同次回执交给另一页。
 * @param {WorkbenchRequest} job
 * @param {AbortSignal} signal
 */
async function dispatch(job, signal) {
  if (job.path !== logout) {
    if (leaving) throw Error();
    return perform(job, signal);
  }
  const epoch = job.logoutEpoch;
  if (
    typeof epoch !== "string" ||
    !/^[a-f0-9]{8}-[a-f0-9]{4}-7[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/iu.test(epoch) ||
    job.method !== "POST"
  )
    throw Error();
  if (confirmed?.epoch === epoch) {
    if (signedIn) throw Error();
    return confirmed.response;
  }
  if (!signedIn || !ref || (leaving && leaving !== epoch)) throw Error();
  if (!leaving) {
    leaving = epoch;
    retireStreams();
  }
  const response = await perform(job, signal);
  if (response.status === 200 && typeof response.text === "string") {
    /** @type {unknown} */
    const envelope = JSON.parse(response.text);
    if (!envelope || typeof envelope !== "object" || !("data" in envelope)) throw Error();
    const data = envelope.data;
    if (!data || typeof data !== "object" || !("ok" in data) || data.ok !== true) throw Error();
    clear();
    leaving = undefined;
    confirmed = { epoch, response };
  }
  return response;
}
/** @type {typeof self & {onconnect:(event:MessageEvent)=>void}} */ (self).onconnect = (event) => {
  const port = /** @type {MessagePort} */ (event.ports[0]);
  /** @param {MessageEvent<WorkbenchRequest>} message */
  port.onmessage = (message) => {
    const job = message.data;
    const admitted = session;
    const reply = /** @type {MessagePort} */ (message.ports[0]);
    const stop = new AbortController();
    reply.onmessage = () => {
      stop.abort();
    };
    queue = queue.then(async () => {
      try {
        stop.signal.throwIfAborted();
        if (admitted !== session) throw Error();
        const result = await dispatch(job, stop.signal);
        if (typeof result.text === "string") reply.postMessage(result);
        else reply.postMessage(result, [result.text]);
      } catch {
        if (job.path === login && !signedIn && admitted === session) clear();
        reply.postMessage(null);
      } finally {
        reply.close();
      }
    });
  };
};
