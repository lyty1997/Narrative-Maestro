/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：书目仅投影本轮可见项，换设备或撤权不得复用游标。
 */
import { expect, it } from "vitest";
import { bookPage } from "../../scripts/native/book-page.ts";

const first = { title: "灯塔", project_id: "a", grant_id: "1", session: "x" };
const second = { title: "灯塔", project_id: "b", grant_id: "2", session: "y" };
it("无授权返回空列表，按编号查找不能泄露未授权标题", () => {
  expect(bookPage([], {})).toEqual({ items: [], next_cursor: null });
  expect(bookPage([first], { project_id: "b" })).toEqual({ error_code: "cli.grant_invalid" });
});
it("重名分开列出，游标不能跨委托、查询或设备使用", () => {
  const rows = [first, second];
  const page = bookPage(rows, { limit: 1 });
  if (!("next_cursor" in page)) throw new Error("缺少分页信息");
  expect(page.items).toEqual([{ title: "灯塔", project_id: "a" }]);
  const next = { limit: 1, cursor: page.next_cursor };
  expect(bookPage(rows, next)).toEqual({ items: [{ title: "灯塔", project_id: "b" }], next_cursor: null });
  const denied = { error_code: "request.invalid_cursor" };
  expect(bookPage(rows, { ...next, q: "灯" })).toEqual(denied);
  expect(bookPage([first], next)).toEqual(denied);
  expect(bookPage([first, { ...second, session: "z" }], next)).toEqual(denied);
  expect(bookPage([{ ...first, grant_id: "3" }, second], next)).toEqual(denied);
});
