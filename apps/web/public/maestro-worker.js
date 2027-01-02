/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：同源复用认证，引用不交给窗口。变更串行执行，未确认的注销只允许同轮续办。
 */

// 同源入口仅映射这个固定的浏览器模块，路径由浏览器相对于站点根目录解析。
import {
  workbenchApi as allowed,
  writerStream,
  responseFields
} from "../../../packages/shared/src/workbench-policy.mjs";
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
let disconnected = false;
// 只留端口的弱引用。工作台失联时也要通知没有在发请求的旧页面。
/** @type {Set<WeakRef<MessagePort>>} */
const pages = new Set();
const release = new FinalizationRegistry(
  /** @param {WeakRef<MessagePort>} page */ (page) => pages.delete(page)
);
function disconnect() {
  if (disconnected) return;
  disconnected = true;
  clear();
  leaving = undefined;
  confirmed = undefined;
  for (const page of pages) page.deref()?.postMessage("disconnected");
  pages.clear();
}

// 静态 Worker 无法导入应用内的 Zod。与 AuthMeResponseSchema 做逐字段差分，
// 在下一项作业出队前完成核验，不能依赖另一页事后解析响应。
/** @param {unknown} value */
function record(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw Error();
  return /** @type {Record<string,unknown>} */ (value);
}
const guid = /^[a-f\d]{8}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{12}$/iu;
/** @param {string} text */
function successData(text) {
  const envelope = record(JSON.parse(text));
  const meta = record(envelope["meta"]);
  if (
    Object.keys(envelope).some((key) => !["data", "meta", "page"].includes(key)) ||
    Object.keys(meta).length !== 2 ||
    !["request_id", "trace_id"].every((key) => typeof meta[key] === "string" && guid.test(meta[key]))
  )
    throw Error();
  if ("page" in envelope) {
    const page = record(envelope["page"]);
    if (
      Object.keys(page).length !== 4 ||
      !["cursor", "next_cursor"].every((key) => page[key] === null || typeof page[key] === "string") ||
      typeof page["has_more"] !== "boolean" ||
      typeof page["limit"] !== "number" ||
      !Number.isSafeInteger(page["limit"]) ||
      page["limit"] <= 0
    )
      throw Error();
  }
  return record(envelope["data"]);
}
/** @param {string} text */
function identity(text) {
  const data = successData(text);
  const user = record(data["user"]),
    tenant = record(data["tenant"]),
    flags = record(data["features"]);
  if (
    typeof user["id"] !== "string" ||
    !guid.test(user["id"]) ||
    (user["name"] !== null && typeof user["name"] !== "string") ||
    (user["image"] !== null && typeof user["image"] !== "string") ||
    typeof user["email"] !== "string" ||
    typeof user["timezone"] !== "string" ||
    typeof tenant["id"] !== "string" ||
    !guid.test(tenant["id"]) ||
    typeof tenant["name"] !== "string" ||
    tenant["role"] !== "owner" ||
    tenant["plan"] !== "free" ||
    ["graph_builder", "stylist", "import_analysis"].some((key) => typeof flags[key] !== "boolean")
  )
    throw Error();
  return user["id"] + "/" + tenant["id"];
}
let owner = "";

/** @param {ReadableStream<Uint8Array>} body @param {AbortSignal} life */
function observe(body, life) {
  const reader = body.getReader();
  const stop = () => {
    void reader.cancel().catch(() => undefined);
  };
  life.addEventListener("abort", stop, { once: true });
  void reader.closed
    .catch(() => {
      if (!life.aborted) disconnect();
    })
    .finally(() => {
      life.removeEventListener("abort", stop);
    });
  return new ReadableStream({
    async pull(controller) {
      const chunk = await reader.read();
      life.throwIfAborted();
      if (chunk.done) controller.close();
      else controller.enqueue(chunk.value);
    },
    cancel() {
      return reader.cancel();
    }
  });
}
function retireStreams() {
  session.abort();
  session = new AbortController();
}
function clear() {
  retireStreams();
  owner = "";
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
  const life = session.signal;
  let result;
  /** @type {WorkbenchReply["text"]} */
  let text;
  try {
    result = await fetch(path, {
      method,
      headers: h,
      ...(body === undefined ? {} : { body }),
      mode: "same-origin",
      // 继承 no-referrer 会让部分浏览器在写入时发送 Origin: null。仅允许同源根，绝不附带页面路径。
      ...(method === "GET" ? {} : { referrerPolicy: "same-origin", referrer: "/" }),
      credentials: "omit",
      redirect: "error",
      cache: "no-store",
      signal: AbortSignal.any([signal, life])
    });
    const stream = writerStream(path) && result.ok;
    if (
      result.status === 502 ||
      (stream && (!result.body || result.headers.get("content-type")?.split(";")[0] !== "text/event-stream"))
    ) {
      void result.body?.cancel().catch(() => undefined);
      throw Error();
    }
    text = stream && result.body ? observe(result.body, life) : await result.text();
    life.throwIfAborted();
    signal.throwIfAborted();
    if (path === me && result.status !== 401) {
      if (
        result.status !== 200 ||
        !signedIn ||
        !ref ||
        typeof text !== "string" ||
        result.headers.get("content-type")?.split(";")[0] !== "application/json"
      )
        throw Error();
      const checked = identity(text);
      if (owner && checked !== owner) throw Error();
      owner = checked;
    }
    // 业务的 401 还可能是作品分享码失效。只有 /me 能对账原登录，登录失败则匿名引用已被消费。
    if (path === me && result.status === 401) {
      const expired = signedIn;
      clear();
      // 仅从已登录切换到匿名时通知。匿名启动和退出后的对账不能递归触发新的核验。
      if (expired) for (const page of pages) page.deref()?.postMessage("session_expired");
    } else if (path === login && !signedIn && !result.ok) clear();
    if (result.ok && (path === csrfPath || path === login)) {
      if (
        result.status !== 200 ||
        typeof text !== "string" ||
        result.headers.get("content-type")?.split(";")[0] !== "application/json"
      )
        throw Error();
      const data = successData(text);
      if (Object.keys(data).length !== 1) throw Error();
      const rotated = result.headers.get(header);
      // 已登录的防伪刷新只可能复用原引用，不能把新匿名上下文当作原登录继续提交。
      if (signedIn && rotated) throw Error();
      if (rotated) ref = rotated;
      if (!ref || (path === login && !rotated)) throw Error();
      csrf = "";
      if (path === csrfPath) {
        const token = data["csrf_token"];
        if (typeof token !== "string" || !token || token.length > 256) throw Error();
        csrf = token;
      } else {
        if (typeof data["user_id"] !== "string" || !guid.test(data["user_id"])) throw Error();
        retireStreams();
        signedIn = true;
      }
    }
  } catch (error) {
    // 只有原连接仍可核实时才允许同轮续办。页面取消和旧轮完成也不代表当前连接失效。
    if (!life.aborted && (!signal.aborted || (path === me && signedIn))) disconnect();
    throw error;
  }
  const fields = responseFields(method, path, result.status, (k) => result.headers.get(k));
  for (const name of ["content-type", "cache-control"]) {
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
  if (disconnected || (!signedIn && ![login, logout, csrfPath, me].includes(job.path))) throw Error();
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
  if (!signedIn || !ref) {
    disconnect();
    throw Error();
  }
  if (leaving && leaving !== epoch) throw Error();
  if (!leaving) {
    leaving = epoch;
    retireStreams();
  }
  const response = await perform(job, signal);
  if (response.status === 401) {
    disconnect();
    throw Error();
  }
  if (response.status === 200 && typeof response.text === "string") {
    // 页面拒绝的回执不能成为同轮退出永远重放的唯一结果。
    if (response.headers["content-type"]?.split(";")[0] !== "application/json") throw Error();
    const data = successData(response.text);
    if (Object.keys(data).length !== 1 || data["ok"] !== true) throw Error();
    clear();
    leaving = undefined;
    confirmed = { epoch, response };
  }
  return response;
}
/** @type {typeof self & {onconnect:(event:MessageEvent)=>void}} */ (self).onconnect = (event) => {
  const port = /** @type {MessagePort} */ (event.ports[0]);
  if (disconnected) port.postMessage("disconnected");
  else {
    const page = new WeakRef(port);
    pages.add(page);
    release.register(port, page);
  }
  /** @param {MessageEvent<WorkbenchRequest>} message */
  port.onmessage = (message) => {
    const job = message.data;
    const admitted = session;
    const reply = /** @type {MessagePort} */ (message.ports[0]);
    const stop = new AbortController();
    reply.onmessage = (event) => {
      if (
        event.data === "timeout" &&
        (admitted === session || (job.path === logout && leaving && job.logoutEpoch === leaving))
      )
        disconnect();
      stop.abort();
    };
    queue = queue.then(async () => {
      try {
        if (admitted !== session) throw Error();
        // 已登录时 /me 是所有页面共享的检查。单页取消只放弃领取结果。
        const sharedCheck = job.path === me && signedIn;
        if (!sharedCheck) stop.signal.throwIfAborted();
        const result = await dispatch(job, sharedCheck ? AbortSignal.timeout(30000) : stop.signal);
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
