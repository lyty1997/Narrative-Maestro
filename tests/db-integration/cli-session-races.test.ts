/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：在原子签发、锁等待与退出边界核对新旧配对共用的预留和唯一消费。
 */

import { createHash } from "node:crypto";
import { afterAll, beforeAll, it, expect } from "vitest";
import { z } from "zod";
import { createUuidV7 as uuid, CliPairPendingSchema, CliGrantSchema } from "@narrative-maestro/shared";
import { openCliFixture, type CliAuthor, type CliFixture } from "./cli-fixture.ts";
import { legacyCatalog } from "./cli-legacy-catalog.ts";
import { observe } from "./cli-lock-wait.ts";
import {
  entry,
  local,
  device,
  trusted,
  grantKey,
  catalogKey,
  previewPath,
  originHeaders,
  type Entry
} from "./cli-session-fixture.ts";

let f: CliFixture;
beforeAll(async () => {
  f = await openCliFixture();
});
afterAll(async () => {
  await f.close();
});
const preview = (a: CliAuthor, p: Entry) =>
  f.web(a, previewPath, { pair_code: p.code }, undefined, originHeaders);
const old = (a: CliAuthor, p: Entry) =>
  f.web(a, a.grants, { pair_code: p.code, question: "旧申请", allow: [], materials: [] }, grantKey());
const catalog = (a: CliAuthor, p: Entry) =>
  f.web(
    a,
    "/api/v1/cli-catalog-grants",
    { pair_code: p.code, session_id: p.identity.session_id, project_ids: [a.project] },
    catalogKey()
  );
const archive = (a: CliAuthor, p: Entry) =>
  legacyCatalog(
    f,
    a,
    { pair_code: p.code, session_id: p.identity.session_id, project_ids: [a.project] },
    catalogKey()
  );
const retired = { status: 403, body: { error_code: "cli.scope_denied" } };
const issue = (a: CliAuthor, p: Entry) => f.web(a, a.grants, p.grant, grantKey());
const used = { status: 409, body: { error_code: "cli.pair_used" } };
const invalid = { status: 401, body: { error_code: "cli.grant_invalid" } };

it("并发登记只生成一份十分钟申请，原号重试不延时，数据库只存验证摘要", async () => {
  const a = await f.author(),
    p = entry(),
    q = entry();
  const created = await Promise.all([local(f, p.begin), local(f, p.begin)]);
  const deadlines = new Set<string>();
  for (const result of [...created, await local(f, p.begin)]) {
    expect(result.status).toBe(201);
    deadlines.add(z.object({ data: CliPairPendingSchema }).parse(result.body).data.pending_until);
  }
  expect(deadlines.size).toBe(1);
  const digest = createHash("sha256")
    .update("nm-proof-v2", "ascii")
    .update(Buffer.from(p.identity.proof, "base64url"))
    .digest("base64url");
  const rows =
    await f.admin`SELECT p.*,c.consumed_at,p.pending_until=p.created_at+interval '10 minutes' AS duration
 FROM cli_pair_sessions p JOIN cli_pair_codes c ON (c.session_id,c.pair_code)=(p.id,p.pair_code) WHERE p.id=${p.identity.session_id}`;
  expect(
    rows.length === 1 &&
      rows[0]?.["proof_digest"] === digest &&
      rows[0]["duration"] === true &&
      rows[0]["consumed_at"] === null
  ).toBe(true);
  expect(JSON.stringify(rows).includes(p.identity.proof)).toBe(false);
  expect(await local(f, { ...q.begin, session_id: p.identity.session_id })).toMatchObject(invalid);
  expect(await local(f, { ...p.begin, session_id: q.identity.session_id })).toMatchObject(used);
  expect(
    await local(f, p.frame("pair.begin", { ...p.registration, assistant: "antigravity" }))
  ).toMatchObject(invalid);
  expect(await local(f, p.frame("pair.begin", { ...p.registration, pair_code: q.code }))).toMatchObject(
    invalid
  );
  expect((await local(f, q.begin)).status).toBe(201);
  expect(
    await f.web(a, a.grants, { ...p.grant, session_id: q.identity.session_id }, grantKey())
  ).toMatchObject(invalid);
  expect((await preview(a, p)).status).toBe(200);
  expect((await preview(a, q)).status).toBe(200);
});

it("同码竞争登记与旧签发时唯一预留决定赢家，原路也不能复用", async () => {
  const a = await f.author(),
    p = entry();
  const [begin, legacy] = await Promise.all([local(f, p.begin), old(a, p)]);
  expect([begin.status, legacy.status].sort()).toEqual([201, 409]);
  const [reserve] =
    await f.admin`SELECT session_id,consumed_at IS NOT NULL AS used FROM cli_pair_codes WHERE pair_code=${p.code}`;
  if (begin.status === 201) {
    expect(legacy).toMatchObject(used);
    expect(reserve).toEqual({ session_id: p.identity.session_id, used: false });
    expect(await catalog(a, p)).toMatchObject(retired);
    expect((await issue(a, p)).status).toBe(201);
  } else {
    expect(begin).toMatchObject(used);
    expect(reserve).toEqual({ session_id: null, used: true });
    expect(await preview(a, p)).toMatchObject(invalid);
    expect(await local(f, p.frame("context"))).toMatchObject(invalid);
    expect((await f.web(a, a.grants, undefined, undefined, { "X-Maestro-Version": "2" })).body).toMatchObject(
      { data: [{ binding: null }] }
    );
  }
  expect(await local(f, p.begin)).toMatchObject(used);
  expect(await old(a, p)).toMatchObject(used);
});

it("同一已登记申请并发授权书目和单书，消费时间与唯一赢家一致", async () => {
  const a = await f.author(),
    p = entry();
  await local(f, p.begin);
  const [rejected, ...results] = await Promise.all([catalog(a, p), issue(a, p), issue(a, p)]);
  expect(rejected).toMatchObject(retired);
  expect(results.map((row) => row.status).sort()).toEqual([201, 409]);
  expect(results.find((row) => row.status === 409)).toMatchObject(used);
  const [fact] = await f.admin`SELECT c.consumed_at=p.bound_at AS consumed,
    (SELECT count(*) FROM cli_catalog_grants WHERE pair_session_id=p.id)
    +(SELECT count(*) FROM cli_grants WHERE pair_session_id=p.id) AS n
   FROM cli_pair_sessions p JOIN cli_pair_codes c ON p.id=c.session_id WHERE p.id=${p.identity.session_id}`;
  expect(fact?.["consumed"]).toBe(true);
  expect(Number(fact?.["n"])).toBe(1);
  expect(await preview(a, p)).toMatchObject(invalid);
  expect(await local(f, p.begin)).toMatchObject(used);
  expect(await old(a, p)).toMatchObject(used);
});

it.each(["catalog", "project"] as const)("迁移前先消费申请的是 %s，另一类授权不得重复绑定", async (first) => {
  const a = await f.author(),
    p = entry();
  expect((await local(f, p.begin)).status).toBe(201);
  if (first === "catalog") {
    expect((await archive(a, p)).status).toBe(201);
    expect(await issue(a, p)).toMatchObject(used);
    expect(await local(f, p.frame("project.list"))).toMatchObject(invalid);
  } else {
    expect((await issue(a, p)).status).toBe(201);
    await expect(archive(a, p)).rejects.toMatchObject({ code: "cli.pair_used" });
    expect((await local(f, p.frame("context"))).status).toBe(200);
  }
  expect(await catalog(a, p)).toMatchObject(retired);
  const [counts] = await f.admin`SELECT
 (SELECT count(*)::int FROM cli_grants WHERE pair_session_id=${p.identity.session_id}) AS project,
 (SELECT count(*)::int FROM cli_catalog_grants WHERE pair_session_id=${p.identity.session_id}) AS catalog`;
  expect(counts).toEqual({ project: Number(first === "project"), catalog: Number(first === "catalog") });
});

it("签发在取锁前有效，等到持锁时已过期便不能消费，清理后旧码仍然无效", async () => {
  const a = await f.author(),
    p = entry(),
    q = entry();
  await local(f, p.begin);
  await f.admin`WITH sample AS (SELECT clock_timestamp()+interval '2 seconds' t)
   UPDATE cli_pair_sessions SET pending_until=t,created_at=t-interval '10 minutes' FROM sample WHERE id=${p.identity.session_id}`;
  expect((await preview(a, p)).status).toBe(200);
  let issued: ReturnType<typeof f.web> | undefined;
  await f.admin.begin(async (tx) => {
    await tx`SELECT 1 FROM cli_pair_sessions WHERE id=${p.identity.session_id} FOR UPDATE`;
    issued = f.web(a, a.grants, p.grant, grantKey());
    await observe(tx);
    await tx`SELECT pg_sleep_until(pending_until+interval '5 milliseconds') FROM cli_pair_sessions WHERE id=${p.identity.session_id}`;
  });
  expect(await issued).toMatchObject(invalid);
  expect(await preview(a, p)).toMatchObject(invalid);
  expect(await local(f, p.frame("status"))).toMatchObject(invalid);
  expect((await local(f, q.begin)).status).toBe(201);
  expect((await f.admin`SELECT id FROM cli_pair_sessions WHERE id=${p.identity.session_id}`).length).toBe(0);
  expect(
    (await f.admin`SELECT session_id FROM cli_pair_codes WHERE pair_code=${p.code} AND consumed_at IS NULL`)
      .length
  ).toBe(1);
  expect(await local(f, p.begin)).toMatchObject(invalid);
  expect(await local(f, { ...entry().begin, session_id: p.identity.session_id })).toMatchObject(invalid);
  expect(await old(a, p)).toMatchObject(used);
  expect(await catalog(a, p)).toMatchObject(retired);
  expect(await issue(a, p)).toMatchObject(invalid);
  expect((await f.web(a, a.grants)).body).toMatchObject({ data: [] });
});

it("设备在预览之后失效，排队的同一申请不能再消费或取得授权", async () => {
  const a = await f.author(),
    p = entry();
  const d = await device(f, "设备", p);
  const send = trusted(f, d);
  expect((await send(p.begin)).status).toBe(201);
  expect((await preview(a, p)).status).toBe(200);
  let issued: ReturnType<typeof issue> | undefined;
  await f.admin.begin(async (tx) => {
    await tx`UPDATE cli_devices SET disabled_at=clock_timestamp() WHERE id=${d.deviceId}`;
    issued = issue(a, p);
    await observe(tx);
  });
  expect(await issued).toMatchObject(invalid);
  expect(await preview(a, p)).toMatchObject(invalid);
  expect(await send(p.frame("status"))).toMatchObject(invalid);
  expect(await old(a, p)).toMatchObject(used);
  expect(
    (
      await f.admin`SELECT session_id FROM cli_pair_codes WHERE session_id=${p.identity.session_id} AND consumed_at IS NULL`
    ).length
  ).toBe(1);
});

it("修改原稿会阻止签发和读取，重放原签发不复活已收回的授权", async () => {
  const a = await f.author(),
    p = entry();
  await local(f, p.begin);
  const draft = { kind: "draft", id: a.chapter, revision: 2 };
  const body = { ...p.grant, materials: [draft] };
  const key = grantKey();
  const create = () => f.web(a, a.grants, body, key);
  const changed = { status: 409, body: { error_code: "cli.basis_changed" } };
  expect(
    await f.web(a, a.grants, { ...p.grant, materials: [{ ...draft, revision: 1 }] }, grantKey())
  ).toMatchObject(changed);
  expect((await preview(a, p)).status).toBe(200);
  const g = z.object({ data: CliGrantSchema }).parse((await create()).body).data;
  const context = p.frame("context");
  expect((await local(f, context)).status).toBe(200);
  await f.admin`UPDATE chapters SET draft_revision=draft_revision+1,draft_content_temp='授权后写下' WHERE id=${a.chapter}`;
  const stalled = await local(f, context);
  expect(stalled).toMatchObject(changed);
  expect(JSON.stringify(stalled.body)).not.toContain("授权后写下");
  expect(
    (await f.web(a, a.grants + "/" + g.grant_id + "/revoke", {}, "cli.grant.revoke:" + uuid())).status
  ).toBe(200);
  expect((await create()).body).toMatchObject({ data: g });
  expect(await local(f, context)).toMatchObject(invalid);
  expect((await f.web(a, a.grants)).body).toMatchObject({ data: [{ state: "revoked" }] });
});

it("原登录退出后不能通过委托查询书目、读稿或取回历史", async () => {
  const a = await f.author(),
    p = entry(),
    q = entry();
  for (const i of [p, q]) await local(f, i.begin);
  expect((await f.web(a, a.grants, p.grant, grantKey())).status).toBe(201);
  expect(await catalog(a, q)).toMatchObject(retired);
  expect((await archive(a, q)).status).toBe(201);
  expect(await local(f, q.frame("project.list"))).toMatchObject(invalid);
  expect((await local(f, p.frame("context"))).status).toBe(200);
  await f.logout(a.token);
  for (const frame of [
    p.frame("status"),
    p.frame("context"),
    p.frame("receipt", { operation_id: uuid() }),
    q.frame("project.list")
  ])
    expect(await local(f, frame)).toMatchObject(invalid);
});
