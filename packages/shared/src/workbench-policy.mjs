/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：Worker、Windows 网关和写作机共用的作者请求清单，不包含设备或账号管理。
 */
const id = "[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}";
const sha = "[0-9a-fA-F]{7,64}";
const project = "projects/" + id;
const chapter = "chapters/" + id;
// 页面和受限通道共用两种精确查询。不得拼入额外开关或任意查询串。
export const workbenchQueries = Object.freeze({
  adoptions: "include_adoptions=true",
  eligibility: "include_draft_eligibility=true"
});
const plan = project + "/materials/chapter_plan/" + id;
const limit = "\\?limit=[1-9][0-9]{0,2}";
const cursor = "(?:&cursor=(?:[A-Za-z0-9_~.-]|%[0-9a-fA-F]{2}){1,2048})?";
const page = limit + cursor;

/** @param {string[]} patterns */
function routes(...patterns) {
  return new RegExp("^/api/v1/(?:" + patterns.join("|") + ")$", "u");
}
const read = routes(
  "auth/me",
  "(?:projects|cli-catalog-grants)" + page,
  project,
  project + "/(?:outline|catalog(?:\\?include_volumes=true)?)",
  project + "/(?:chapters|cli-grants)" + page,
  project + "/rules" + limit + "(?:&chapter_number=[1-9][0-9]{0,9})?(?:&volume_id=" + id + ")?" + cursor,
  project + "/(?:cli-grants|cli-contributions|director/writings)/" + id,
  project + "/cli-contributions" + page + "(?:&chapter_id=" + id + ")?(?:&operation_id=" + id + ")?",
  project + "/director/messages" + limit + "(?:&include_(?:source|workspace)=true)?" + cursor,
  plan + "/versions" + page,
  project + "/materials/(?:chapter_plan|manuscript)/" + id + "/versions/" + id,
  chapter + "\\?include_content=(?:true|false)",
  chapter + "/(?:draft|plan)",
  ...Object.values(workbenchQueries).map((query) => chapter + "/workbench\\?" + query),
  chapter + "/versions(?:" + page + "|/" + sha + ")",
  chapter + "/diff\\?base=" + sha + "&head=" + sha
);
const create = routes(
  "projects",
  "cli-pair-previews",
  "cli-catalog-grants/" + id + "/revoke",
  project + "/(?:chapters|rules|outlines|director/messages|stages/advance|cli-grants)",
  project + "/cli-grants/" + id + "/(?:extend|revoke|director/turns)",
  plan + "/confirmations",
  "outlines/" + id + "/delete",
  chapter + "/(?:draft/(?:adoptions|discard)|generate|review-decisions|publish|revert)"
);
const edit = routes("(?:outlines|rules)/" + id, chapter + "/draft");
const generation = routes(chapter + "/generate");
const director = routes(project + "/director/messages");
export const DIRECTOR_FINAL_REPLAY_HEADER = "X-Director-Idempotency-Status";
export const DIRECTOR_FINAL_REPLAY_VALUE = "failed_final";
const replayHeader = DIRECTOR_FINAL_REPLAY_HEADER.toLowerCase();

// 三个中继只转发已声明的业务响应语义。会话引用、缓存和安全头仍由各边界分别处理。
/** @param {string} method @param {string} path @param {number} status @param {(key:string)=>unknown} get */
export function responseFields(method, path, status, get) {
  /** @type {Record<string,string>} */
  const fields = {};
  for (const name of ["x-request-id", "x-trace-id", "retry-after"]) {
    const value = get(name);
    if (typeof value === "string" && value) fields[name] = value;
  }
  if (
    method === "POST" &&
    status >= 400 &&
    status <= 599 &&
    director.test(path) &&
    get(replayHeader) === DIRECTOR_FINAL_REPLAY_VALUE
  )
    fields[replayHeader] = DIRECTOR_FINAL_REPLAY_VALUE;
  return fields;
}

/** @param {string} path */
export function writerStream(path) {
  return generation.test(path);
}

/** @param {string} method @param {unknown} path */
export function workbenchApi(method, path) {
  if (typeof path !== "string" || path.length > 4096 || path.includes("..")) return false;
  switch (method) {
    case "GET":
      return path === "/api/auth/csrf" || read.test(path);
    case "POST":
      return path === "/api/auth/login" || path === "/api/auth/logout" || create.test(path);
    case "PATCH":
      return edit.test(path);
    default:
      return false;
  }
}
