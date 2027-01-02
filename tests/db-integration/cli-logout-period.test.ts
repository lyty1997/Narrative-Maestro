/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：从独立委托核对创作期退出、锁后判定、原号回执和旧周期兼容。
 */

import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { createUuidV7 } from "@narrative-maestro/shared";
import { expect, it } from "vitest";
import { twin } from "./cli-device-books.ts";
import { openCliFixture, type CliAuthor, type CliFixture } from "./cli-fixture.ts";
import { observe } from "./cli-lock-wait.ts";
import { device, entry, grantKey, local, originHeaders, trusted } from "./cli-session-fixture.ts";
import { originKey } from "./origin-session-fixture.ts";
import { mapTestMigration, roles } from "./test-roles.ts";

async function authorize(f: CliFixture, a: CliAuthor) {
  const p = entry("codex", "independent");
  const d = await device(f, "创作期退出", p);
  const digest = createHash("sha256").update(a.token).digest("hex");
  const [binding] =
    await f.admin`SELECT public.cli_bind_device_account(${d.deviceId},${a.tenantId},${a.userId},${digest}) AS ok`;
  expect(binding?.["ok"]).toBe(true);
  const call = trusted(f, d);
  const send = (op: string, payload: object = {}) => call({ ...p.frame(op, payload), v: 3 });
  expect((await send("pair.begin", { pair_code: p.code, mode: "independent" })).status).toBe(201);
  const approved = await f.web(
    a,
    a.grants,
    { ...p.grant, expected_grant_id: null, period: { hours: 8 } },
    grantKey(),
    { ...originHeaders, "X-Maestro-Version": "3" }
  );
  expect(approved.status).toBe(201);
  const ref = p.identity.session_id;
  const action = createUuidV7();
  const logout = (id = action) => send("auth.logout", { operation_id: id });
  const state = async () => {
    const [row] = await f.admin`SELECT g.period_kind AS kind, g.revoked_at IS NOT NULL AS revoked,
       p.ended_at IS NOT NULL AS ended, g.revoked_at=p.ended_at AS simultaneous,
       (SELECT count(*)::int FROM public.idempotency_keys i WHERE i.resource_id=g.id
        AND i.operation_type='cli.grant.end' AND i.status='succeeded') AS receipts
       FROM public.cli_grants g JOIN public.cli_pair_sessions p ON p.id=g.pair_session_id
       WHERE p.id=${ref}`;
    return row;
  };
  return { ref, logout, state, status: () => send("status") };
}

const untouched = { kind: "creation", revoked: false, ended: false, simultaneous: null, receipts: 0 };
const completed = { kind: "creation", revoked: true, ended: true, simultaneous: true, receipts: 1 };

it.each(["有效", "自然到期", "到期清理"] as const)(
  "原登录%s后，八小时独立委托只结束本书并只认原号回执",
  async (mode) => {
    const f = await openCliFixture();
    try {
      const a = await f.author();
      const current = await authorize(f, a);
      const other = await authorize(f, await twin(f, a));
      if (mode !== "有效")
        await f.admin`UPDATE sessions SET expires=clock_timestamp()-interval '1 minute' WHERE session_token=${originKey(a.token)}`;
      if (mode === "到期清理") await f.admin`DELETE FROM sessions WHERE session_token=${originKey(a.token)}`;
      expect(await current.state()).toEqual(untouched);
      expect((await current.status()).status).toBe(200);
      const result = await current.logout();
      expect(result).toMatchObject({ status: 200, body: { data: { ended: true } } });
      expect(await current.logout()).toMatchObject({ status: 200, body: { data: { ended: true } } });
      expect((await current.logout(createUuidV7())).status).toBe(401);
      expect((await current.status()).status).toBe(401);
      expect(await current.state()).toEqual(completed);
      expect((await other.status()).status).toBe(200);
      expect(await other.state()).toEqual(untouched);
    } finally {
      await f.close();
    }
  }
);

it("主动注销已撤权，旧独立退出不能补造成功回执", async () => {
  const f = await openCliFixture();
  try {
    const a = await f.author();
    const current = await authorize(f, a);
    await f.logout(a.token);
    expect((await current.status()).status).toBe(401);
    expect((await current.logout()).status).toBe(401);
    expect(await current.state()).toEqual({ ...untouched, revoked: true });
  } finally {
    await f.close();
  }
});

it("创作期退出等待授权锁跨过本书截止，拒绝且不结束委托", async () => {
  const f = await openCliFixture();
  try {
    const a = await f.author();
    const current = await authorize(f, a);
    let pending: ReturnType<typeof current.logout> | undefined;
    try {
      await f.admin.begin(async (tx) => {
        await tx`UPDATE cli_grants SET expires_at=clock_timestamp()+interval '1 second' WHERE pair_session_id=${current.ref}`;
        pending = current.logout();
        await observe(tx);
        await tx`SELECT pg_sleep_until(expires_at) FROM cli_grants WHERE pair_session_id=${current.ref}`;
      });
    } finally {
      await pending;
    }
    expect((await pending)?.status).toBe(401);
    expect(await current.state()).toEqual(untouched);
  } finally {
    await f.close();
  }
});

it("旧周期单书在退出锁定原登录前过期，保留授权与委托原状", async () => {
  const f = await openCliFixture();
  try {
    const a = await f.author();
    const p = entry("codex", "independent");
    expect((await local(f, p.begin)).status).toBe(201);
    expect((await f.web(a, a.grants, p.grant, grantKey())).status).toBe(201);
    let pending: ReturnType<typeof local> | undefined;
    try {
      await f.admin.begin(async (tx) => {
        await tx`UPDATE sessions SET expires=clock_timestamp()-interval '1 minute' WHERE session_token=${originKey(a.token)}`;
        pending = local(f, p.frame("auth.logout", { operation_id: createUuidV7() }));
        await observe(tx);
      });
    } finally {
      await pending;
    }
    expect((await pending)?.status).toBe(401);
    const [row] = await f.admin`SELECT g.period_kind, g.revoked_at IS NULL AND p.ended_at IS NULL AS intact
      FROM cli_grants g JOIN cli_pair_sessions p ON p.id=g.pair_session_id WHERE p.id=${p.identity.session_id}`;
    expect(row).toEqual({ period_kind: "legacy", intact: true });
  } finally {
    await f.close();
  }
});

function migration(name: string) {
  return mapTestMigration(
    readFileSync(new URL("../../packages/core/migrations/" + name + ".sql", import.meta.url), "utf8")
  );
}

it("0060 原位升降只替换退出内部实现，保留协议入口、角色权限和既有回执", async () => {
  const f = await openCliFixture();
  try {
    const current = await authorize(f, await f.author());
    expect((await current.logout()).status).toBe(200);
    await f.admin.begin(async (tx) => {
      const routine = async () => {
        const [row] = await tx`SELECT p.oid, p.prosrc, p.proacl::text AS acl, p.prosecdef,
          has_function_privilege(${roles.app},p.oid,'EXECUTE') AS direct_app,
          has_function_privilege(${roles.system},p.oid,'EXECUTE') AS direct_system,
          has_function_privilege(${roles.app},'public.cli_end_pair(uuid,uuid,text,text,uuid,uuid)','EXECUTE') AS wrapper
          FROM pg_proc p WHERE p.oid='public.cli_end_pair_0048(uuid,uuid,text,text,uuid,uuid)'::regprocedure`;
        return row;
      };
      const applied = await routine();
      expect(applied).toMatchObject({
        prosecdef: true,
        direct_app: false,
        direct_system: false,
        wrapper: true
      });
      await tx.unsafe(migration("0060_cli_period_logout.down")).simple();
      expect(await routine()).toEqual({
        ...applied,
        prosrc: migration("0046_cli_logout").split("$finish$")[1]
      });
      await tx.unsafe(migration("0060_cli_period_logout")).simple();
      expect(await routine()).toEqual(applied);
    });
    expect((await current.logout()).status).toBe(200);
    expect(await current.state()).toEqual(completed);
  } finally {
    await f.close();
  }
});
