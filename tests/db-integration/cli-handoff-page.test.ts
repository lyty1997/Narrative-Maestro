/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：活动授权在当前页之外时仍须与列表快照一致，按本人本书读取详情。
 */

import { afterAll, beforeAll, expect, it } from "vitest";
import {
  CliGrantSchema,
  CliListedGrantSchema,
  CliBoundGrantSchema,
  createUuidV7 as uuid
} from "@narrative-maestro/shared";
import { z } from "zod";
import { openCliFixture, type CliFixture } from "./cli-fixture.ts";
import { anotherLogin, book, issue } from "./cli-activity-fixture.ts";
import { entry, grantKey, local } from "./cli-session-fixture.ts";

let f: CliFixture;
beforeAll(async () => {
  f = await openCliFixture();
});
afterAll(async () => {
  await f.close();
});

const v2 = { "X-Maestro-Version": "2" };
const single = z.object({ data: CliBoundGrantSchema });
const page = z.object({
  data: z.array(CliBoundGrantSchema),
  page: z.object({ next_cursor: z.string().nullable() }),
  meta: z.object({ active_grant_id: z.uuid().nullable() })
});

it("活动授权位于页尾、页首、空页外，分页不插队，详情不跨书或租户", async () => {
  const a = await book(f),
    b = await anotherLogin(f, a),
    other = await f.author();
  const read = (cursor = "") =>
    f.web(b, b.grants + "?limit=1" + (cursor ? "&cursor=" + cursor : ""), undefined, undefined, v2);
  const empty = await read();
  const expired = await issue(f, a);
  await expired.revoke();
  const p = entry("claude_code");
  await local(f, p.begin);
  const issued = await f.web(a, a.grants, p.grant, grantKey());
  const g = z.object({ data: CliGrantSchema }).parse(issued.body).data;
  const path = a.grants + "/" + g.grant_id;
  // 先看位于第一页的活动授权，再在仅有旧记录的第二页核对同一指针。
  const head = await read();
  const cursor = z.object({ page: z.object({ next_cursor: z.string() }) }).parse(head.body).page.next_cursor;
  const tail = await read(cursor);
  const out = await f.web(b, path, undefined, undefined, v2);
  expect([empty.status, head.status, tail.status, out.status]).toEqual([200, 200, 200, 200]);
  expect(page.parse(empty.body)).toMatchObject({ data: [], meta: { active_grant_id: null } });
  expect(page.parse(head.body)).toMatchObject({
    data: [{ grant_id: g.grant_id }],
    meta: { active_grant_id: g.grant_id }
  });
  expect(page.parse(tail.body)).toMatchObject({
    data: [{ grant_id: expired.id }],
    meta: { active_grant_id: g.grant_id },
    page: { next_cursor: null }
  });
  const full = single.parse(out.body).data;
  expect(full).toEqual(page.parse(head.body).data[0]);
  expect(full.binding).toMatchObject({ assistant: "claude_code" });
  expect(out.cache).toBe("no-store");
  // 已签发行按创建微秒排，不能用 UUID 顺序推断活动行。
  await f.admin`UPDATE cli_grants SET created_at=created_at-interval '4 minutes',
    last_author_activity_at=last_author_activity_at-interval '4 minutes',
    expires_at=expires_at-interval '4 minutes' WHERE id=${g.grant_id}`;
  const first = page.parse((await read()).body);
  expect(first).toMatchObject({ data: [{ grant_id: expired.id }], meta: { active_grant_id: g.grant_id } });
  const last = page.parse((await read(z.string().parse(first.page.next_cursor))).body);
  expect(last).toMatchObject({
    data: [{ grant_id: g.grant_id }],
    meta: { active_grant_id: g.grant_id },
    page: { next_cursor: null }
  });
  const legacy = await f.web(b, b.grants);
  expect(legacy.body).not.toHaveProperty("meta.active_grant_id");
  z.object({ data: z.array(CliListedGrantSchema) }).parse(legacy.body);
  const old = await f.web(b, path);
  z.object({ data: CliListedGrantSchema }).parse(old.body);
  const sibling = uuid();
  await f.admin`INSERT INTO projects(id,tenant_id,title,template_id,git_repo_path)
      VALUES(${sibling},${a.tenantId},'另一部作品','xuanhuan',${sibling})`;
  for (const response of [
    await f.web(other, path, undefined, undefined, v2),
    await f.web(other, other.grants + "/" + g.grant_id, undefined, undefined, v2),
    await f.web(a, path.replace(a.project, sibling), undefined, undefined, v2),
    await f.web(a, a.grants + "/" + uuid(), undefined, undefined, v2)
  ]) {
    expect(response).toMatchObject({ status: 404, body: { error_code: "cli.resource_not_found" } });
    expect(JSON.stringify(response.body)).not.toContain(g.grant_id);
  }
  expect((await f.web(a, path, undefined, undefined, { ...v2, Cookie: "" })).status).toBe(401);
  expect((await f.web(a, path + "?limit=1")).status).toBe(400);
  expect((await f.web(a, path, undefined, undefined, { "X-Maestro-Version": "3" })).status).toBe(200);
  expect((await f.web(a, path, undefined, undefined, { "X-Maestro-Version": "4" })).status).toBe(400);
  // 复用原游标。作者看完上一页后记录位置改变，页内不再有条目也必须能找到活动授权。
  await f.admin`UPDATE cli_grants SET created_at=created_at+interval '4 minutes',
    last_author_activity_at=last_author_activity_at+interval '4 minutes',
    expires_at=expires_at+interval '4 minutes' WHERE id=${g.grant_id}`;
  const none = page.parse((await read(z.string().parse(first.page.next_cursor))).body);
  expect(none).toMatchObject({
    data: [],
    meta: { active_grant_id: g.grant_id },
    page: { next_cursor: null }
  });
  await f.logout(a.token);
  expect(page.parse((await read()).body).meta.active_grant_id).toBeNull();
  expect(single.parse((await f.web(b, path, undefined, undefined, v2)).body).data.state).toBe(
    "session_ended"
  );
});
