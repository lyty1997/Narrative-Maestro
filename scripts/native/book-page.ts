/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：仅汇总本次已在线核实的单书标题，翻页重新绑定查询与委托集合。
 */
import { createHash } from "node:crypto";
import { CliSessionStatusSchema, type CliSessionStatus } from "@narrative-maestro/shared";
import { LostSession, checkBooks } from "./delegation.ts";
import { recoverBookSessions, resume, resolveBook } from "./independent.ts";
import type { Registration } from "./package.ts";

type Project = Extract<CliSessionStatus, { scope: "project" }>;

// MCP 与管理窗口使用同一在线筛选。未能核实某本书时不能从缓存拼出书目；
// 收集后再次核对本机选择，拦住读取下一本书时并发退出、切机或更换授权。
export async function verifiedBooks(row: Registration, signal: AbortSignal, project?: string) {
  const sessions = project
    ? [await resolveBook(row, project, signal)]
    : (await recoverBookSessions(row, signal)).sort();
  const books: Project[] = [];
  for (const id of sessions) {
    signal.throwIfAborted();
    const response = await resume(row, { session_id: id, command: { op: "status" } }, signal);
    if ("error_code" in response) {
      if (response.error_code === "cli.grant_invalid") continue;
      return response;
    }
    const status = CliSessionStatusSchema.parse(response);
    if (!("binding" in status) || status.scope !== "project" || status.binding.session_id !== id)
      throw new LostSession();
    books.push(status);
  }
  signal.throwIfAborted();
  checkBooks(row, books, project);
  return books;
}

interface Book {
  project_id: string;
  title: string;
  grant_id: string;
  session: string;
}
function summary({ project_id, title }: Book) {
  return { project_id, title };
}
export function bookPage(visible: Book[], args: Record<string, unknown>) {
  if (args["project_id"]) {
    const hit = visible.find((book) => book.project_id === args["project_id"]);
    return hit ? summary(hit) : { error_code: "cli.grant_invalid" };
  }
  const query = (typeof args["q"] === "string" ? args["q"] : "").trim().toLowerCase();
  const limit = Number(args["limit"] ?? 20);
  const items = visible.filter((book) => book.title.toLowerCase().includes(query));
  const hash = createHash("sha256")
    .update(JSON.stringify([visible, query, limit]))
    .digest("base64url");
  const cursor = args["cursor"];
  const offset = typeof cursor === "string" ? Number(cursor.split("_", 1)[0]) : 0;
  if (
    cursor &&
    (!Number.isSafeInteger(offset) ||
      offset <= 0 ||
      offset >= items.length ||
      offset % limit ||
      cursor !== `${offset}_${hash}`)
  )
    return { error_code: "request.invalid_cursor" };
  const end = offset + limit;
  return {
    items: items.slice(offset, end).map(summary),
    next_cursor: end < items.length ? `${end}_${hash}` : null
  };
}
