/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：在真实回环端点上验证查找书名的授权快照、归属、翻页、失效和跨类型唯一性。
 */

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";
import { createUuidV7 } from "@narrative-maestro/shared";
import { legacyCatalog } from "./cli-legacy-catalog.ts";
import { roles } from "./test-roles.ts";
import { revokeSingle, openCliFixture, pairing, type CliAuthor, type CliFixture } from "./cli-fixture.ts";

let f: CliFixture;
beforeAll(async () => {
  f = await openCliFixture();
});
afterAll(async () => {
  await f.close();
});
const web = "/api/v1/cli-catalog-grants";
const retired = { status: 403, body: { error_code: "cli.scope_denied" } };
const create = () => "cli.catalog.authorize:" + createUuidV7();
const grant = z.object({
  data: z.object({ grant_id: z.uuid(), project_ids: z.array(z.uuid()), state: z.string() })
});
const invalid = { status: 401, body: { error_code: "cli.grant_invalid" } };
const book = z.strictObject({ project_id: z.uuid(), title: z.string(), updated_at: z.iso.datetime() });
const page = z.object({ data: z.array(book), page: z.object({ next_cursor: z.string().nullable() }) });
async function newBook(a: CliAuthor, title: string) {
  const id = createUuidV7();
  await f.admin`INSERT INTO projects(id,tenant_id,title,template_id,git_repo_path)
 VALUES (${id},${a.tenantId},${title},'xuanhuan',${id})`;
  return id;
}
function single(a: CliAuthor, pair_code: string) {
  return f.web(
    a,
    a.grants,
    { pair_code, question: "只让助手看这本书", materials: [], allow: [] },
    "cli.grant.create:" + createUuidV7()
  );
}
async function authorize(a: CliAuthor, ids: string[]) {
  const p = pairing();
  const body = { pair_code: p.code, project_ids: ids };
  const key = create();
  expect(await f.web(a, web, body, key)).toMatchObject({ ...retired, cache: "no-store" });
  const response = await legacyCatalog(f, a, body, key);
  expect(response.status).toBe(201);
  const data = grant.parse(response.body).data;
  expect(data.project_ids.toSorted()).toEqual([...new Set(ids.map((id) => id.toLowerCase()))].sort());
  expect(JSON.stringify(response.body)).not.toContain(p.code);
  return { ...p, body, key, id: data.grant_id };
}
describe("#512 授权书目", () => {
  it("单书检索等待项目更新后返回新标题，等待跨截止不交付", async () => {
    const a = await f.author(),
      other = a.project;
    const p = pairing();
    const res = await single(a, p.code);
    expect(res.status).toBe(201);
    const id = z.object({ data: z.object({ grant_id: z.uuid() }) }).parse(res.body).data.grant_id;
    async function lookup(expire: boolean) {
      if (expire)
        await f.admin`UPDATE cli_grants SET expires_at=clock_timestamp()+interval '2 seconds' WHERE id=${id}`;
      let pending: ReturnType<CliFixture["cli"]> | undefined;
      await f.admin.begin(async (tx) => {
        await tx`UPDATE projects SET title='刚刚更新的作品', updated_at=clock_timestamp()+interval '1 minute' WHERE id=${other}`;
        pending = f.cli(p.secret, "projects");
        for (let retry = 0; retry < 140; retry++) {
          const [row] =
            await tx`SELECT EXISTS(SELECT FROM pg_stat_activity WHERE datname=current_database() AND pg_backend_pid()=ANY(pg_blocking_pids(pid))) AS waiting`;
          if (row?.["waiting"] === true) {
            if (expire)
              await tx`SELECT pg_sleep_until(expires_at+interval '5 milliseconds') FROM cli_grants WHERE id=${id}`;
            return;
          }
          await tx`SELECT pg_stat_clear_snapshot(),pg_sleep(0.01)`;
        }
        throw new Error("未观测到检索等待项目锁");
      });
      if (!pending) throw new Error("没有发出检索请求");
      return pending;
    }
    const fresh = page.parse((await lookup(false)).body);
    expect(fresh.data.map((p) => p.title)).toEqual(["刚刚更新的作品"]);
    const expired = await lookup(true);
    expect(expired).toMatchObject({ status: 401, body: { error_code: "cli.grant_invalid" } });
    expect(JSON.stringify(expired.body)).not.toContain("刚刚更新的作品");
  });
  it("停发后仍要求登录和防伪标记，旧许可按原登录截短，越权和过期都不交出书名", async () => {
    const a = await f.author(),
      b = await f.author();
    const body = { pair_code: pairing().code, project_ids: [a.project] };
    expect((await f.web(a, web, body, create(), { Cookie: "" })).status).toBe(401);
    expect((await f.web(a, web, body, create(), { "X-CSRF-Token": "wrong" })).status).toBe(403);
    await f.admin`UPDATE sessions SET expires=now()+interval '25 minutes' WHERE user_id=${a.userId}`;
    const p = await authorize(a, [a.project]);
    const [proof] = await f.admin`SELECT
      g.expires_at=s.expires AS capped,
      position(s.session_token in row_to_json(g)::text)=0 AND position(${p.secret} in row_to_json(g)::text)=0 AS clean,
      has_column_privilege(${roles.app},'cli_catalog_grants','project_ids','UPDATE') AS expand,
      has_table_privilege(${roles.system},'cli_catalog_grants','SELECT') AS scan,
      has_table_privilege(${roles.app},'cli_pair_codes','SELECT') AS codes
      FROM cli_catalog_grants g JOIN sessions s USING(user_id) WHERE g.id=${p.id}`;
    expect(proof).toEqual({ capped: true, clean: true, expand: false, scan: false, codes: false });
    const q = await authorize(a, [a.project]);
    const listed = z.object({
      data: z.array(z.object({ grant_id: z.uuid() })),
      page: z.object({ next_cursor: z.string().nullable() })
    });
    const head = listed.parse((await f.web(a, web + "?limit=1")).body);
    expect(head.data).toEqual([{ grant_id: q.id }]);
    if (!head.page.next_cursor) throw new Error("缺少许可翻页");
    const url = web + "?limit=1&cursor=" + head.page.next_cursor;
    expect(listed.parse((await f.web(a, url)).body).data).toEqual([{ grant_id: p.id }]);
    const crossed = await f.web(b, url);
    expect(JSON.stringify(crossed.body)).not.toContain(p.id);
    expect(crossed).toMatchObject({ status: 400, body: { error_code: "request.invalid_cursor" } });
    await f.admin`UPDATE cli_catalog_grants SET created_at=created_at-interval '26 minutes',
      last_author_activity_at=last_author_activity_at-interval '26 minutes',expires_at=expires_at-interval '26 minutes' WHERE id=${p.id}`;
    expect(await f.cli(p.secret, "projects")).toMatchObject({
      status: 401,
      body: { error_code: "cli.grant_invalid" }
    });
    await f.admin`UPDATE sessions SET expires=now()-interval '1 second' WHERE user_id=${a.userId}`;
    expect(await f.cli(q.secret, "projects/" + a.project)).toMatchObject({
      status: 401,
      body: { error_code: "cli.grant_invalid" }
    });
  });
  it("同名、字面检索与限定归属，旧书目不能读书或扩权，单书只返回自身", async () => {
    const a = await f.author("雾%_里来信"),
      b = await f.author("雾%_里来信");
    const other = await newBook(a, "雾里来信续篇"),
      hidden = await newBook(a, "雾里私稿");
    const p = await authorize(a, [a.project, other, a.project.toUpperCase()]);
    const later = await newBook(a, "雾里的新书");
    for (const path of [
      "status",
      "projects",
      "projects/" + a.project,
      "context",
      "receipts/" + createUuidV7()
    ]) {
      expect(await f.cli(p.secret, path)).toMatchObject(invalid);
    }
    expect(await f.web(a, web, p.body, p.key)).toMatchObject(retired);
    const replay = await legacyCatalog(f, a, p.body, p.key);
    expect(grant.parse(replay.body).data.grant_id).toBe(p.id);
    expect(await f.web(a, web, { ...p.body, project_ids: [later] }, p.key)).toMatchObject(retired);
    expect(
      await f.cli(
        p.secret,
        "contributions",
        { basis_id: createUuidV7(), text: "不可写入", kind: "discussion" },
        "cli.contribution.create:" + createUuidV7()
      )
    ).toMatchObject(invalid);
    const one = pairing();
    const created = await single(a, one.code);
    expect(created.status).toBe(201);
    const read = (path = "projects") => f.cli(one.secret, path);
    await f.admin`UPDATE projects SET updated_at=CASE WHEN id=${a.project} THEN
    '2026-02-10T04:00:00.000002Z'::timestamptz ELSE '2026-02-10T04:00:00.000001Z'::timestamptz END
    WHERE tenant_id=${a.tenantId}`;
    const start = "projects?limit=1&q=" + encodeURIComponent("雾");
    const first = await read(start);
    expect(first.cache).toBe("no-store");
    expect(first.status).toBe(200);
    const result = page.parse(first.body);
    expect(result.data.map((i) => i.project_id)).toEqual([a.project]);
    expect(JSON.stringify(first.body)).not.toMatch(/total|tenant|session|digest|只在原稿可见|雾里私稿/u);
    expect(result.page.next_cursor).toBeNull();
    expect(page.parse((await read("projects?q=%25_")).body).data).toEqual(result.data);
    expect(z.object({ data: book }).parse((await read("projects/" + a.project)).body).data).toEqual(
      result.data[0]
    );
    for (const id of [other, hidden, later, b.project, createUuidV7(), "invalid"]) {
      expect(await read("projects/" + id)).toMatchObject({
        status: 404,
        body: { error_code: "cli.resource_not_found" }
      });
    }
    const another = await authorize(a, [a.project, other]);
    for (const query of ["q=", "q=%20", "q=a&q=b", "tenant_id=" + a.tenantId, "cursor=foo&limit=0"])
      expect((await read("projects?" + query)).status).toBe(400);
    await f.admin`UPDATE projects SET deleted_at=now() WHERE id=${other}`;
    expect((await read("projects/" + other)).status).toBe(404);
    expect(page.parse((await read()).body).data).toEqual(result.data);
    expect((await f.web(b, web)).body).toMatchObject({ data: [] });
    expect(
      await f.web(b, web + "/" + p.id + "/revoke", {}, "cli.catalog.revoke:" + createUuidV7())
    ).toMatchObject({ status: 404, body: { error_code: "cli.resource_not_found" } });
    expect(
      (await f.web(a, web + "/" + p.id + "/revoke", {}, "cli.catalog.revoke:" + createUuidV7())).body
    ).toMatchObject({ data: { state: "revoked" } });
    for (const url of ["status", start, "projects/" + a.project, "context"])
      expect(await f.cli(p.secret, url)).toMatchObject(invalid);
    expect((await read()).status).toBe(200);
    expect(await f.web(a, web, { ...p.body, pair_code: pairing().code }, create())).toMatchObject(retired);
    expect(await f.web(a, web, { pair_code: p.code, project_ids: [a.project] }, create())).toMatchObject(
      retired
    );
    await revokeSingle(
      f,
      a,
      z.object({ data: z.object({ grant_id: z.uuid() }) }).parse(created.body).data.grant_id
    );
    expect(await single(a, p.code)).toMatchObject({ status: 409, body: { error_code: "cli.pair_used" } });
    await f.logout(a.token);
    expect((await f.cli(another.secret, "projects")).status).toBe(401);
  });
  it("书目停发不消耗分享码，单书与跨作者书目并发只有单书能成功", async () => {
    const a = await f.author(),
      b = await f.author(),
      p = pairing();
    const same = { pair_code: p.code, project_ids: [b.project] };
    const dual = await Promise.all([single(a, p.code), f.web(b, web, same, create())]);
    expect(dual[0].status).toBe(201);
    expect(dual[1]).toMatchObject(retired);
    const { data } = z.object({ data: z.object({ grant_id: z.uuid() }) }).parse(dual[0].body);
    await revokeSingle(f, a, data.grant_id);
    const singleCode = pairing();
    expect((await single(a, singleCode.code)).status).toBe(201);
    expect(
      await f.web(a, web, { ...same, pair_code: singleCode.code, project_ids: [a.project] }, create())
    ).toMatchObject(retired);
    const other = await newBook(a, "新的同系列书");
    expect(
      page.parse((await f.cli(singleCode.secret, "projects")).body).data.map((i) => i.project_id)
    ).toEqual([a.project]);
    expect((await f.cli(singleCode.secret, "projects/" + other)).status).toBe(404);
    expect((await f.cli(singleCode.secret, "context")).status).toBe(200);
    const code = pairing().code;
    const mixed = { pair_code: code, project_ids: [a.project, b.project] };
    expect(await f.web(a, web, mixed, create())).toMatchObject(retired);
    expect(await f.web(a, web, { ...mixed, project_ids: [a.project] }, create())).toMatchObject(retired);
    expect((await f.web(a, web)).body).toMatchObject({ data: [] });
    expect((await f.web(b, web)).body).toMatchObject({ data: [] });
    for (const data of [
      { ...mixed, project_ids: [] },
      { ...mixed, project_ids: [other], user_id: a.userId }
    ])
      expect(await f.web(a, web, data, create())).toMatchObject(retired);
  });
});
