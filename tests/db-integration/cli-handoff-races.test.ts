/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：通过 PostgreSQL 实际锁等待、写入故障与重放检查交接的唯一性和事务边界。
 */

import { originKey } from "./origin-session-fixture.ts";
import { afterAll, beforeAll, expect, it } from "vitest";
import { CliGrantSchema, createUuidV7 as uuid, CLI_GRANT_ACTIVITY_PATH } from "@narrative-maestro/shared";
import { z } from "zod";
import { openCliFixture, pairing, type CliFixture } from "./cli-fixture.ts";
import { anotherLogin, book, issue, updated, invalid, key } from "./cli-activity-fixture.ts";
import { entry, grantKey, local, device, trusted } from "./cli-session-fixture.ts";
import { roles } from "./test-roles.ts";
import { observe } from "./cli-lock-wait.ts";

let f: CliFixture;
beforeAll(async () => {
  f = await openCliFixture();
});
afterAll(async () => {
  await f.close();
});
const grant = z.object({ data: CliGrantSchema });
const changed = { status: 409, body: { error_code: "cli.handoff_changed", params: {} } };

it.each([true, false])("同书两次确认只能签发一份，原来有授权 %s", async (hasOld) => {
  const a = await book(f),
    b = await anotherLogin(f, a);
  const old = hasOld ? await issue(f, a) : null;
  const shelf = await issue(f, a, "catalog");
  const other = uuid();
  await f.admin`INSERT INTO projects(id,tenant_id,title,template_id,git_repo_path)
    VALUES (${other},${a.tenantId},'别册','xuanhuan',${other})`;
  const sibling = await issue(f, a, "project", other);
  const x = entry(),
    y = entry("antigravity");
  const dx = trusted(f, await device(f, "甲", x)),
    dy = trusted(f, await device(f, "乙", y));
  expect((await dx(x.begin)).status).toBe(201);
  expect((await dy(y.begin)).status).toBe(201);
  const check = old ? { expected_grant_id: old.id } : {};
  const left = grantKey(),
    right = grantKey();
  const begin = () =>
    Promise.all([
      f.web(a, a.grants, { ...x.grant, ...check }, left),
      f.web(b, b.grants, { ...y.grant, ...check }, right)
    ]);
  let pending: ReturnType<typeof begin> | undefined;
  await f.admin.begin(async (tx) => {
    await tx`SELECT id FROM projects WHERE id=${a.project} FOR UPDATE`;
    pending = begin();
    await observe(tx);
  });
  if (!pending) throw new Error("两个窗口都应已提交");
  const responses = await pending;
  expect(responses.map((r) => r.status).sort()).toEqual([201, 409]);
  const won = responses[0].status === 201;
  const winner = grant.parse(responses[won ? 0 : 1].body).data;
  expect(responses[won ? 1 : 0]).toMatchObject(changed);
  const status = await Promise.all([dx(x.frame("status")), dy(y.frame("status"))]);
  expect(status[won ? 0 : 1]).toMatchObject({
    status: 200,
    body: { data: { state: "active", grant_id: winner.grant_id } }
  });
  expect(status[won ? 1 : 0]).toMatchObject({ status: 200, body: { data: { state: "pending" } } });
  if (old) {
    expect(await f.cli(old.secret)).toMatchObject(invalid);
    expect(await old.touch()).toMatchObject(updated(false));
  }
  const fresh = won ? y : x;
  const later = await f.web(b, b.grants, { ...fresh.grant, expected_grant_id: winner.grant_id }, grantKey());
  expect(later.status).toBe(201);
  const replay = await begin();
  expect(grant.parse(replay[won ? 0 : 1].body).data).toEqual(winner);
  expect(replay[won ? 1 : 0]).toMatchObject(changed);
  const remaining =
    await f.admin`SELECT id FROM cli_grants WHERE project_id=${a.project} AND revoked_at IS NULL`;
  expect([...remaining]).toEqual([{ id: grant.parse(later.body).data.grant_id }]);
  expect(await f.cli(shelf.secret)).toMatchObject(invalid);
  expect((await shelf.state()).revoked).toBe(false);
  expect((await f.cli(sibling.secret)).status).toBe(200);
});

it("收回旧权并消费新申请后注入落库失败，旧权限和新码都能继续使用", async () => {
  const a = await book(f),
    old = await issue(f, a);
  const p = entry();
  expect((await local(f, p.begin)).status).toBe(201);
  const before = await old.state(),
    body = { ...p.grant, expected_grant_id: old.id, question: "事务核对专用章" };
  // nextval 不随事务回滚，只有观察到两项变更后才留下证据。
  await f.admin`CREATE SEQUENCE cli_handoff_observed`;
  await f.admin`CREATE FUNCTION public.test_handoff_failure() RETURNS trigger LANGUAGE plpgsql
    SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $fn$ BEGIN
    IF NEW.question='事务核对专用章' AND EXISTS(
      SELECT FROM public.cli_grants g WHERE g.project_id=NEW.project_id AND g.revoked_at IS NOT NULL
    ) AND EXISTS(SELECT FROM public.cli_pair_codes WHERE session_id=NEW.pair_session_id AND consumed_at IS NOT NULL) THEN
      PERFORM nextval('public.cli_handoff_observed');
      RAISE EXCEPTION 'injected failure';
    END IF;
    RETURN NEW;
    END $fn$`;
  await f.admin`CREATE TRIGGER zz_handoff_failure AFTER INSERT ON cli_grants
    FOR EACH ROW EXECUTE FUNCTION public.test_handoff_failure()`;
  try {
    const failed = await f.web(a, a.grants, body, grantKey());
    expect(failed.status).toBe(500);
    expect((await f.admin`SELECT is_called FROM cli_handoff_observed`)[0]).toEqual({ is_called: true });
    expect(JSON.stringify(failed.body)).not.toContain("injected failure");
    expect(await old.state()).toEqual(before);
    expect((await f.cli(old.secret, "context")).status).toBe(200);
    expect((await local(f, p.frame("status"))).body).toMatchObject({ data: { state: "pending" } });
    const [result] = await f.admin`SELECT count(*)::int AS n FROM cli_grants WHERE project_id=${a.project}`;
    expect(result).toEqual({ n: 1 });
  } finally {
    await f.admin`DROP TRIGGER zz_handoff_failure ON cli_grants`;
    await f.admin`DROP FUNCTION public.test_handoff_failure()`;
    await f.admin`DROP SEQUENCE cli_handoff_observed`;
  }
  expect((await f.web(a, a.grants, body, grantKey())).status).toBe(201);
  expect(await f.cli(old.secret)).toMatchObject(invalid);
});

it("原登录锁等待期间旧权到期，旧确认失效，重新确认空位才可归档", async () => {
  const a = await book(f),
    old = await issue(f, a),
    b = await anotherLogin(f, a),
    p = entry();
  await local(f, p.begin);
  await f.admin`UPDATE cli_grants SET expires_at=clock_timestamp()+interval '2 seconds' WHERE id=${old.id}`;
  let pending: ReturnType<typeof f.web> | undefined;
  await f.admin.begin(async (tx) => {
    await tx`SELECT 1 FROM sessions WHERE session_token=${originKey(a.token)} FOR UPDATE`;
    pending = f.web(b, b.grants, { ...p.grant, expected_grant_id: old.id }, grantKey());
    await observe(tx);
    await tx`SELECT pg_sleep_until(expires_at+interval '5 milliseconds') FROM cli_grants WHERE id=${old.id}`;
  });
  expect(await pending).toMatchObject(changed);
  expect((await local(f, p.frame("status"))).body).toMatchObject({ data: { state: "pending" } });
  expect((await f.web(b, b.grants, { ...p.grant, expected_grant_id: null }, grantKey())).status).toBe(201);
  const [archived] =
    await f.admin`SELECT revoked_at IS NULL AND retired_at IS NOT NULL AS retired FROM cli_grants WHERE id=${old.id}`;
  expect(archived).toEqual({ retired: true });
  expect((await f.web(b, b.grants + "/" + old.id)).body).toMatchObject({ data: { state: "expired" } });
});

it("核对过的材料已变更或新设备停用时，旧授权原样有效，未消费新申请", async () => {
  const a = await book(f),
    old = await issue(f, a),
    p = entry("antigravity");
  const d = await device(f, "等待交接", p),
    send = trusted(f, d);
  expect((await send(p.begin)).status).toBe(201);
  const state = await old.state();
  const next = { ...p.grant, expected_grant_id: old.id };
  const body = { ...next, materials: [{ kind: "draft", id: a.chapter, revision: 1 }] };
  expect(await f.web(a, a.grants, body, grantKey())).toMatchObject({
    status: 409,
    body: { error_code: "cli.basis_changed" }
  });
  expect((await send(p.frame("status"))).body).toMatchObject({ data: { state: "pending" } });
  expect(await old.state()).toEqual(state);
  let switching: ReturnType<typeof f.web> | undefined;
  await f.admin.begin(async (tx) => {
    await tx`UPDATE cli_devices SET disabled_at=clock_timestamp() WHERE id=${d.deviceId}`;
    switching = f.web(a, a.grants, next, grantKey());
    await observe(tx);
  });
  expect(await switching).toMatchObject(invalid);
  expect(await old.state()).toEqual(state);
  expect((await f.cli(old.secret, "context")).status).toBe(200);
  expect(
    (await f.admin`SELECT consumed_at FROM cli_pair_codes WHERE session_id=${p.identity.session_id}`)[0]
  ).toEqual({ consumed_at: null });
});

it("旧设备停用后空位可签发。即使恢复旧设备，旧授权也不重新参与读取、活动或写入", async () => {
  const a = await book(f),
    p = entry(),
    q = entry("antigravity");
  const d = await device(f, "原设备", p),
    send = trusted(f, d);
  expect((await send(p.begin)).status).toBe(201);
  const old = grant.parse((await f.web(a, a.grants, p.grant, grantKey())).body).data;
  await local(f, q.begin);
  await f.admin`UPDATE cli_devices SET disabled_at=clock_timestamp() WHERE id=${d.deviceId}`;
  expect(await f.web(a, a.grants, { ...q.grant, expected_grant_id: old.grant_id }, grantKey())).toMatchObject(
    changed
  );
  const current = grant.parse(
    (await f.web(a, a.grants, { ...q.grant, expected_grant_id: null }, grantKey())).body
  ).data;
  await f.admin`UPDATE cli_devices SET disabled_at=NULL WHERE id=${d.deviceId}`;
  const list = await f.web(a, a.grants, undefined, undefined, { "X-Maestro-Version": "2" });
  expect(list.body).toMatchObject({
    meta: { active_grant_id: current.grant_id },
    data: [{ state: "active" }, { state: "session_ended" }]
  });
  expect(await send(p.frame("status"))).toMatchObject(invalid);
  expect(
    await f.web(
      a,
      CLI_GRANT_ACTIVITY_PATH,
      { scope: "project", grant_id: old.grant_id, project_id: a.project },
      key()
    )
  ).toMatchObject(updated(false));
  expect(
    await send(
      p.frame("submit", {
        basis_id: old.basis_id,
        operation_id: uuid(),
        executor: "codex",
        text: "已过时",
        kind: "discussion"
      })
    )
  ).toMatchObject(invalid);
  expect((await local(f, q.frame("context"))).status).toBe(200);
  await f.admin.begin(async (tx) => {
    await tx`SET LOCAL ROLE ${tx(roles.app)}`;
    await tx`SELECT set_config('app.tenant_id',${a.tenantId},true),set_config('app.user_id',${a.userId},true)`;
    const [row] = await tx`SELECT public.cli_lock_source('project',${a.project},${old.grant_id}) AS live,
      public.cli_grant_writable(${a.project},${old.grant_id}) AS writable,
      has_column_privilege(current_user,'cli_grants','retired_at','UPDATE') AS edit`;
    expect(row).toEqual({ live: false, writable: false, edit: false });
  });
});

it.each(["旧码", "新申请"] as const)("两本书同时用同一%s交接，失败的书保留原权", async (version) => {
  const a = await book(f),
    b = await anotherLogin(f, a),
    other = uuid();
  await f.admin`INSERT INTO projects(id,tenant_id,title,template_id,git_repo_path)
    VALUES (${other},${a.tenantId},'同名册','xuanhuan',${other})`;
  const first = await issue(f, a),
    second = await issue(f, b, "project", other);
  const p = entry("antigravity"),
    legacy = pairing();
  if (version === "新申请") expect((await local(f, p.begin)).status).toBe(201);
  const body =
    version === "新申请" ? p.grant : { pair_code: legacy.code, question: "一本书", materials: [], allow: [] };
  const left = grantKey(),
    right = grantKey();
  const before = await Promise.all([first.state(), second.state()]);
  const [x, y] = await Promise.all([
    f.web(a, first.grants, { ...body, expected_grant_id: first.id }, left),
    f.web(b, second.grants, { ...body, expected_grant_id: second.id }, right)
  ]);
  expect([x.status, y.status].sort()).toEqual([201, 409]);
  const won = x.status === 201;
  const winner = grant.parse((won ? x : y).body).data;
  expect(won ? y : x).toMatchObject({ status: 409, body: { error_code: "cli.pair_used" } });
  const current = version === "新申请" ? await local(f, p.frame("status")) : await f.cli(legacy.secret);
  expect(current.body).toMatchObject({
    data: { grant_id: winner.grant_id, project_id: won ? a.project : other }
  });
  const original = won ? second : first;
  expect(await original.state()).toEqual(before[won ? 1 : 0]);
  expect((await f.cli(original.secret)).body).toMatchObject({ data: { grant_id: original.id } });
  expect(await f.cli(won ? first.secret : second.secret)).toMatchObject(invalid);
});

it("交接在预留行等待到新申请超时，消费和撤回均须回滚", async () => {
  const a = await book(f),
    old = await issue(f, a),
    p = entry();
  const before = await old.state();
  expect((await local(f, p.begin)).status).toBe(201);
  const ref = p.identity.session_id;
  await f.admin`WITH moment AS (SELECT clock_timestamp()+interval '2 seconds' t)
    UPDATE cli_pair_sessions SET pending_until=t, created_at=t-interval '10 minutes' FROM moment WHERE id=${ref}`;
  let change: ReturnType<typeof f.web> | undefined;
  await f.admin.begin(async (tx) => {
    await tx`SELECT 1 FROM cli_pair_codes WHERE session_id=${ref} FOR UPDATE`;
    change = f.web(a, a.grants, { ...p.grant, expected_grant_id: old.id }, grantKey());
    await observe(tx);
    await tx`SELECT pg_sleep_until(pending_until+interval '5 milliseconds') FROM cli_pair_sessions WHERE id=${ref}`;
  });
  expect(await change).toMatchObject(invalid);
  expect(await old.state()).toEqual(before);
  expect((await f.cli(old.secret, "context")).status).toBe(200);
  const [state] = await f.admin`SELECT p.bound_at,c.consumed_at FROM cli_pair_sessions p
    JOIN cli_pair_codes c ON c.session_id=p.id WHERE p.id=${ref}`;
  expect(state).toEqual({ bound_at: null, consumed_at: null });
});
