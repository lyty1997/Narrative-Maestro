/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：观测 PostgreSQL 的真实阻塞关系，检验授权跨过截止、撤权和原登录竞态。
 */

import type postgres from "postgres";
import { createUuidV7 as uuid } from "@narrative-maestro/shared";
import { afterAll, beforeAll, expect, it } from "vitest";
import { openCliFixture, type CliFixture } from "./cli-fixture.ts";
import { book, issue, updated, invalid, key } from "./cli-activity-fixture.ts";
import { roles } from "./test-roles.ts";
let f: CliFixture;
beforeAll(async () => {
  f = await openCliFixture();
});
afterAll(async () => {
  await f.close();
});

async function observe(tx: postgres.TransactionSql, depth = 1) {
  for (let attempt = 0; attempt < 150; attempt++) {
    const [row] = await tx`WITH waiting AS (
    SELECT pid,pg_blocking_pids(pid) AS blocked_by FROM pg_stat_activity
    WHERE datname=current_database() AND pid<>pg_backend_pid()
  ) SELECT EXISTS(SELECT FROM waiting w WHERE pg_backend_pid()=ANY(w.blocked_by)
      AND (${depth}::int=1 OR EXISTS(SELECT FROM waiting v WHERE w.pid=ANY(v.blocked_by)))) AS ready`;
    if (row?.["ready"] === true) return;
    await tx`SELECT pg_stat_clear_snapshot(),pg_sleep(0.01)`;
  }
  throw new Error("未观测到预期的行锁等待");
}

it.each(["project", "catalog"] as const)(
  "%s 事务在授权到期前开始，等到持锁时已过期便不能延长",
  async (scope) => {
    const a = await book(f),
      g = await issue(f, a, scope);
    const table = f.admin(scope === "project" ? "cli_grants" : "cli_catalog_grants");
    await f.admin`UPDATE ${table} SET expires_at=clock_timestamp()+interval '2 seconds' WHERE id=${g.id}`;
    const before = await g.state();
    let pending: ReturnType<typeof g.touch> | undefined;
    await f.admin.begin(async (tx) => {
      await tx`SELECT id FROM ${table} WHERE id=${g.id} FOR UPDATE`;
      pending = g.touch();
      await observe(tx);
      await tx`SELECT pg_sleep_until(expires_at+interval '3 milliseconds') FROM ${table} WHERE id=${g.id}`;
    });
    expect(await pending).toMatchObject(updated(false));
    expect(await g.state()).toEqual({ ...before, live: false });
    expect(await f.cli(g.secret)).toMatchObject(invalid);
  }
);

it("原登录行在授权行之后等待，锁后必须再取当前时间", async () => {
  const a = await book(f),
    g = await issue(f, a);
  await f.admin`UPDATE cli_grants SET expires_at=clock_timestamp()+interval '2 seconds' WHERE id=${g.id}`;
  let pending: ReturnType<typeof g.touch> | undefined;
  await f.admin.begin(async (tx) => {
    await tx`SELECT 1 FROM sessions WHERE session_token=${a.token} FOR UPDATE`;
    pending = g.touch();
    await observe(tx);
    await tx`SELECT pg_sleep_until(expires_at+interval '3 milliseconds') FROM cli_grants WHERE id=${g.id}`;
  });
  expect(await pending).toMatchObject(updated(false));
  expect(await f.cli(g.secret)).toMatchObject(invalid);
});

it.each(["project", "catalog"] as const)("%s 撤权先提交，排队的旧活动不可延时", async (scope) => {
  const a = await book(f),
    g = await issue(f, a, scope);
  const table = f.admin(scope === "project" ? "cli_grants" : "cli_catalog_grants");
  const before = await g.state();
  let pending: ReturnType<typeof g.touch> | undefined;
  await f.admin.begin(async (tx) => {
    await tx`UPDATE ${table} SET revoked_at=clock_timestamp() WHERE id=${g.id}`;
    pending = g.touch();
    await observe(tx);
  });
  expect(await pending).toMatchObject(updated(false));
  expect(await g.state()).toEqual({ ...before, revoked: true });
  expect(await f.cli(g.secret)).toMatchObject(invalid);
});
it("活动已锁定授权时网页撤权排队，撤权落库后成功回执绝不复活授权", async () => {
  const a = await book(f),
    g = await issue(f, a);
  const k = key();
  let pending: ReturnType<typeof g.touch> | undefined, revoke: ReturnType<typeof g.revoke> | undefined;
  await f.admin.begin(async (tx) => {
    await tx`SELECT 1 FROM sessions WHERE session_token=${a.token} FOR UPDATE`;
    pending = g.touch(k);
    await observe(tx);
    revoke = g.revoke();
    await observe(tx, 2);
  });
  expect(await pending).toMatchObject(updated(true));
  expect(await revoke).toMatchObject({ status: 200, body: { data: { state: "revoked" } } });
  const end = await g.state();
  expect(await g.touch(k)).toMatchObject(updated(true));
  expect(await g.touch()).toMatchObject(updated(false));
  expect(await g.state()).toEqual(end);
  expect(await f.cli(g.secret)).toMatchObject(invalid);
});
it.each(["project", "catalog"] as const)(
  "%s 原登录终止后，系统按配对摘要也不能解析作者身份",
  async (scope) => {
    const a = await book(f),
      g = await issue(f, a, scope);
    const resolve = () =>
      f.admin.begin(async (tx) => {
        await tx`SET LOCAL ROLE ${tx(roles.system)}`;
        return tx`SELECT count(*)::int AS count FROM cli_principal(${g.code})`;
      });
    expect(await resolve()).toMatchObject([{ count: 1 }]);
    await f.logout(a.token);
    expect(await resolve()).toMatchObject([{ count: 0 }]);
  }
);

it.each(["project", "catalog"] as const)(
  "%s 网页认证通过后原登录在等待中结束，活动不能恢复访问",
  async (scope) => {
    const a = await book(f),
      g = await issue(f, a, scope);
    const initial = await g.state();
    let pending: ReturnType<typeof g.touch> | undefined;
    await f.admin.begin(async (tx) => {
      await tx`DELETE FROM sessions WHERE session_token=${a.token}`;
      pending = g.touch();
      await observe(tx);
    });
    expect(await pending).toMatchObject(updated(false));
    expect(await g.state()).toEqual(initial);
    expect(await f.cli(g.secret)).toMatchObject(invalid);
    expect((await g.touch()).status).toBe(401);
  }
);

it.each(["contribution", "question"])(
  "数据库单独写入 %s 等待原登录时过期，行策略拒绝迟到结果",
  async (kind) => {
    const a = await book(f),
      g = await issue(f, a);
    await f.admin`UPDATE cli_grants SET expires_at=clock_timestamp()+interval '2 seconds' WHERE id=${g.id}`;
    async function write() {
      await f.admin.begin(async (tx) => {
        await tx`SET LOCAL ROLE ${tx(roles.app)}`;
        await tx`SELECT set_config('app.tenant_id',${a.tenantId},true),set_config('app.user_id',${a.userId},true)`;
        if (kind === "contribution") {
          await tx`INSERT INTO cli_contributions(id,tenant_id,user_id,project_id,grant_id,basis_id,operation_id,kind,body,source)
        SELECT ${uuid()},tenant_id,user_id,project_id,id,basis_id,${uuid()},'discussion','迟到的建议','external_cli'
        FROM cli_grants WHERE id=${g.id}`;
        } else {
          await tx`INSERT INTO cli_director_turns(id,tenant_id,user_id,project_id,grant_id,basis_id,operation_id,conversation_id,expected_revision,client_message_id,question)
        SELECT ${uuid()},g.tenant_id,g.user_id,g.project_id,g.id,g.basis_id,${uuid()},c.id,0,${uuid()},'迟到的问题'
        FROM cli_grants g JOIN conversations c ON g.project_id=c.project_id WHERE g.id=${g.id}`;
        }
      });
    }
    let result: Promise<unknown> | undefined;
    await f.admin.begin(async (tx) => {
      await tx`SELECT 1 FROM sessions WHERE session_token=${a.token} FOR UPDATE`;
      result = write().then(
        () => "inserted",
        (e: unknown) => e
      );
      await observe(tx);
      await tx`SELECT pg_sleep_until(expires_at+interval '3 milliseconds') FROM cli_grants WHERE id=${g.id}`;
    });
    expect(await result).toMatchObject({ code: "42501" });
    expect(await f.admin`SELECT FROM cli_operation_ids WHERE grant_id=${g.id}`).toHaveLength(0);
  }
);

it("角色不能绕过专用过程延长截止、伪造初值或更改授权范围", async () => {
  const a = await book(f),
    g = await issue(f, a);
  for (const table of ["cli_grants", "cli_catalog_grants"]) {
    const [row] = await f.admin`SELECT
   has_column_privilege(${roles.app},${table},'last_author_activity_at','UPDATE') AS edit,
   has_column_privilege(${roles.app},${table},'expires_at','UPDATE') AS extend,
   has_column_privilege(${roles.app},${table},'revoked_at','UPDATE') AS revoke,
   has_function_privilege(${roles.app},'record_cli_author_activity(text,uuid,uuid,text)','EXECUTE') AS activity,
   has_function_privilege(${roles.system},'record_cli_author_activity(text,uuid,uuid,text)','EXECUTE') AS bypass`;
    expect(row).toEqual({ edit: false, extend: false, revoke: true, activity: true, bypass: false });
  }
  await expect(f.admin`INSERT INTO cli_catalog_grants(id,tenant_id,user_id,pair_code,session_digest,project_ids,created_at,last_author_activity_at,expires_at)
    SELECT gen_random_uuid(),tenant_id,user_id,repeat('Q',43),session_digest,ARRAY[project_id],created_at,created_at+interval '1 minute',expires_at
    FROM cli_grants WHERE id=${g.id}`).rejects.toMatchObject({ code: "23514" });
  expect((await f.cli(g.secret)).status).toBe(200);
});
