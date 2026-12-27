/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：验证活动查询逐页识别仍有效的旧授权，并拒绝混合分页结果。
 */

import { afterEach, expect, it, vi } from "vitest";
import {
  createUuidV7 as uuid,
  type CliBoundCatalogGrant,
  type CliBoundGrant
} from "@narrative-maestro/shared";
import { readClocks } from "../../apps/web/src/features/cli/activity-api.ts";
import { grantPage } from "../../apps/web/src/features/cli/api.ts";
import { catalogPage } from "../../apps/web/src/features/cli/catalog-api.ts";

vi.mock("../../apps/web/src/features/cli/api.ts", () => ({ grantPage: vi.fn() }));
vi.mock("../../apps/web/src/features/cli/catalog-api.ts", () => ({ catalogPage: vi.fn() }));

const book = uuid();
const signal = new AbortController().signal;
const base = (state: CliBoundGrant["state"]) => ({
  grant_id: uuid(),
  binding: null,
  state,
  created_at: new Date().toISOString(),
  expires_at: new Date(Date.now() + 3600000).toISOString()
});
const grant = (state: CliBoundGrant["state"]): CliBoundGrant => ({
  ...base(state),
  scope: "project",
  project_id: book,
  basis_id: uuid(),
  title: "样书",
  allow: ["discussion"],
  materials: [],
  chapter_id: null
});
const catalog = (): CliBoundCatalogGrant => ({ ...base("active"), project_ids: [book] });
afterEach(() => {
  vi.resetAllMocks();
});

it("活跃授权限于第二页时也读取。只保留 ID、状态和时间，不留下标题和材料", async () => {
  const target = grant("active");
  vi.mocked(grantPage)
    .mockResolvedValueOnce({
      items: Array.from({ length: 20 }, () => grant("revoked")),
      next: "page2",
      activeId: target.grant_id
    })
    .mockResolvedValueOnce({ items: [target], next: null, activeId: target.grant_id });
  const rows = await readClocks(book, signal);
  expect(rows.size).toBe(21);
  expect(rows.get(target.grant_id)).toEqual({ state: "active", expires_at: target.expires_at });
  expect(grantPage).toHaveBeenLastCalledWith(book, "page2", expect.objectContaining({ signal }));
  expect(catalogPage).not.toHaveBeenCalled();
});

it("书目各页分别计时，重复授权和循环游标都不会装入活动队列", async () => {
  const a = catalog(),
    b = catalog();
  const page = vi.mocked(catalogPage);
  page.mockResolvedValueOnce({ items: [a], next: "page2" }).mockResolvedValueOnce({ items: [b], next: null });
  expect([...(await readClocks("catalog", signal)).keys()]).toEqual([a.grant_id, b.grant_id]);
  page.mockResolvedValueOnce({ items: [a], next: "page2" }).mockResolvedValueOnce({ items: [a], next: null });
  await expect(readClocks("catalog", signal)).rejects.toThrow("列表已变化");
  page
    .mockResolvedValueOnce({ items: [a], next: "page2" })
    .mockResolvedValueOnce({ items: [b], next: "page2" });
  await expect(readClocks("catalog", signal)).rejects.toThrow("重复页");
  expect(grantPage).not.toHaveBeenCalled();
});

it("交接改变页间活动指针或整本书缺少该记录时不装入活动队列", async () => {
  const a = grant("active"),
    b = grant("active");
  const page = vi.mocked(grantPage);
  page
    .mockResolvedValueOnce({ items: [a], next: "page2", activeId: a.grant_id })
    .mockResolvedValueOnce({ items: [b], next: null, activeId: b.grant_id });
  await expect(readClocks(book, signal)).rejects.toThrow("列表已变化");
  page.mockResolvedValueOnce({ items: [grant("expired")], next: null, activeId: a.grant_id });
  await expect(readClocks(book, signal)).rejects.toThrow("列表已变化");
});
