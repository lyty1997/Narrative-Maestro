/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：用真实网页响应解析核对全书活动指针与页外详情，异常时不得确认交接。
 */

import { afterEach, expect, it, vi } from "vitest";
import { createUuidV7 as uuid, type CliBoundGrant } from "@narrative-maestro/shared";
import { activeGrant, grantOverview } from "../../apps/web/src/features/cli/api.ts";
import { readClocks } from "../../apps/web/src/features/cli/activity-api.ts";
import { disposeDefaultAuthEpochCoordinator } from "../../apps/web/src/api/browser-auth-epoch-platform.ts";

const project = uuid(),
  path = "/api/v1/projects/" + project + "/cli-grants";
const current: CliBoundGrant = {
  scope: "project",
  project_id: project,
  grant_id: uuid(),
  title: "样书",
  state: "active",
  basis_id: uuid(),
  materials: [],
  allow: [],
  chapter_id: null,
  created_at: new Date().toISOString(),
  expires_at: new Date(Date.now() + 3600000).toISOString(),
  binding: { assistant: "antigravity", device_name: "电脑", mode: "foreground", session_id: uuid() }
};
const inactive = (): CliBoundGrant => ({ ...current, grant_id: uuid(), state: "revoked" });
const meta = { request_id: uuid(), trace_id: uuid() };
const page = (data: CliBoundGrant[], active: string | null | undefined, next: string | null = null) =>
  Response.json({
    data,
    meta: { ...meta, active_grant_id: active },
    page: { cursor: null, next_cursor: next, limit: 20, has_more: !!next }
  });
const head = () => page(Array.from({ length: 20 }, inactive), current.grant_id, "later");
const read = (signal?: AbortSignal) => activeGrant(project, { traceId: uuid(), ...(signal && { signal }) });
const mock = (first: Response, detail = current) => {
  const fetch = vi
    .fn<typeof globalThis.fetch>()
    .mockResolvedValueOnce(first)
    .mockResolvedValueOnce(Response.json({ data: detail, meta }));
  vi.stubGlobal("fetch", fetch);
  return fetch;
};
afterEach(async () => {
  vi.unstubAllGlobals();
  await disposeDefaultAuthEpochCoordinator();
});

it("历史书目核对只调用 v3 只读列表，不上报活动或续签", async () => {
  const { grant_id, state, created_at, expires_at } = current;
  const fetch = mock(
    Response.json({
      data: [{ grant_id, state, created_at, expires_at, project_ids: [project], binding: null }],
      meta,
      page: { cursor: null, next_cursor: null, limit: 20, has_more: false }
    })
  );
  const clocks = await readClocks("catalog", new AbortController().signal);
  expect(clocks.get(grant_id)).toEqual({ state, expires_at });
  expect(
    fetch.mock.calls.map(([url, init]) => [
      url,
      init?.method,
      new Headers(init?.headers).get("x-maestro-version")
    ])
  ).toEqual([["/api/v1/cli-catalog-grants?limit=20", "GET", "3"]]);
});

it("有后页时只按全书活动指针取本人本书详情。页内和空位不额外读取", async () => {
  const fetch = mock(head());
  expect(await read()).toEqual(current);
  expect(
    fetch.mock.calls.map(([url, init]) => [url, new Headers(init?.headers).get("x-maestro-version")])
  ).toEqual([
    [path + "?limit=20", "3"],
    [path + "/" + current.grant_id, "3"]
  ]);
  mock(head());
  const view = await grantOverview(project, { traceId: uuid() });
  expect(view.items).toHaveLength(21);
  expect(view.items[0]).toEqual(current);
  expect(view.next).toBe("later");
  const hit = mock(page([current], current.grant_id));
  expect(await read()).toEqual(current);
  expect(hit).toHaveBeenCalledTimes(1);
  const empty = mock(page([], null));
  expect(await read()).toBeNull();
  expect(empty).toHaveBeenCalledTimes(1);
});
it("v3 页外详情保留设备共享范围，不填入旧助手身份", async () => {
  const shared: CliBoundGrant = {
    ...current,
    binding: { sharing: "device", device_name: "电脑", mode: "independent", session_id: uuid() }
  };
  mock(head(), shared);
  expect(await read()).toStrictEqual(shared);
});
it.each(["其他作品", "其他授权", "已收回"] as const)("页外详情为%s时不能拿旧快照确认", async (why) => {
  mock(head(), {
    ...current,
    ...(why === "其他作品"
      ? { project_id: uuid() }
      : why === "其他授权"
        ? { grant_id: uuid() }
        : { state: "revoked" })
  });
  await expect(read()).rejects.toThrow("授权已变化");
});
it.each(["缺字段", "重复行", "活动行不符", "全书无记录却有指针", "同一行已收回"] as const)(
  "授权列表%s时不显示确认按钮",
  async (why) => {
    const first = {
      缺字段: page([], undefined),
      重复行: page([current, current], current.grant_id),
      活动行不符: page([current], null),
      全书无记录却有指针: page([], current.grant_id),
      同一行已收回: page([{ ...current, state: "revoked" }], current.grant_id)
    };
    const fetch = mock(first[why]);
    await expect(read()).rejects.toThrow();
    expect(fetch).toHaveBeenCalledTimes(1);
  }
);
