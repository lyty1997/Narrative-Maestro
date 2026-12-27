/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：仅汇总本次已在线核实的单书标题，翻页重新绑定查询与委托集合。
 */
import { createHash } from "node:crypto";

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
