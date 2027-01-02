/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：用独立数据库核对会话键、原授权、跨机隔离和迁移回退边界。
 */
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { device, entry, grantKey, originHeaders, trusted } from "./cli-session-fixture.ts";
import { book, invalid, issue } from "./cli-activity-fixture.ts";
import { openCliFixture } from "./cli-fixture.ts";
import { originKey } from "./origin-session-fixture.ts";
import { mapTestMigration, roles } from "./test-roles.ts";

const me = "/api/v1/auth/me";
it("原站仅持久化摘要；存储键不能登录或撤权，原 Cookie 退出撤销原授权", async () => {
  const f = await openCliFixture();
  try {
    const a = await book(f);
    const key = originKey(a.token);
    const [row] = await f.admin`SELECT session_token=${key} AS hashed,
      has_table_privilege(${roles.app},'public.sessions','SELECT') AS readable
      FROM sessions WHERE user_id=${a.userId}`;
    expect(row).toEqual({ hashed: true, readable: false });
    const g = await issue(f, a);
    for (const token of [key, key.slice(3), "wb:" + key.slice(3)]) {
      expect((await f.web(a, me, undefined, undefined, { Cookie: "nm.session=" + token })).status).toBe(401);
      await f.logout(token);
    }
    expect((await f.web(a, me)).status).toBe(200);
    expect((await f.cli(g.secret)).status).toBe(200);
    await f.logout(a.token);
    expect((await f.web(a, me)).status).toBe(401);
    expect(await f.cli(g.secret)).toMatchObject(invalid);
    const [legacy] = await f.admin`SELECT public.cli_project_state(g,clock_timestamp()) AS state
      FROM cli_grants g WHERE id=${g.id}`;
    expect(legacy?.["state"]).toBe("session_ended");
  } finally {
    await f.close();
  }
});

it("显式退出只撤销原登录的八小时委托，即使登录行已经自然清理", async () => {
  const f = await openCliFixture();
  try {
    const a = await f.author();
    const p = entry("codex", "independent");
    const d = await device(f, "Windows", p);
    const key = originKey(a.token);
    await f.admin`SELECT cli_bind_device_account(${d.deviceId},${a.tenantId},${a.userId},${key.slice(3)})`;
    const send = (op: string, fields: object = {}) => trusted(f, d)({ ...p.frame(op, fields), v: 3 });
    expect((await send("pair.begin", { pair_code: p.code, mode: "independent" })).status).toBe(201);
    const grant = await f.web(
      a,
      a.grants,
      { ...p.grant, expected_grant_id: null, period: { hours: 8 } },
      grantKey(),
      { ...originHeaders, "X-Maestro-Version": "3" }
    );
    expect(grant.status).toBe(201);
    await f.admin`DELETE FROM sessions WHERE session_token=${key}`;
    await f.logout(key);
    expect((await send("context")).status).toBe(200);
    await f.logout(a.token);
    expect((await send("context")).status).toBe(401);
    const [row] =
      await f.admin`SELECT revoked_at IS NOT NULL AS revoked FROM cli_grants WHERE project_id=${a.project} AND period_kind='creation' AND session_digest=${key.slice(3)}`;
    expect(row?.["revoked"]).toBe(true);
  } finally {
    await f.close();
  }
});

function migration(direction: "" | ".down"): string {
  return mapTestMigration(
    readFileSync(
      new URL(
        "../../packages/core/migrations/0059_origin_session_keys" + direction + ".sql",
        import.meta.url
      ),
      "utf8"
    )
  );
}

it("旧原站与跨机键同表升级，保留原登录期限及委托，非空回退失败且空表可升降升", async () => {
  const f = await openCliFixture();
  try {
    const a = await book(f);
    const g = await issue(f, a);
    const key = originKey(a.token);
    const wb = "wb:" + randomBytes(32).toString("hex");
    const down = migration(".down"),
      up = migration("");
    const oldToken = randomBytes(32).toString("base64url");
    let migrated: string | undefined;
    const rollback = new Error("rollback isolated DDL");
    // 在事务内用同构空表演练，不清空其他测试的登录，结束时连同函数定义一起回滚。
    await expect(
      f.admin.begin(async (tx) => {
        await tx`ALTER TABLE public.sessions RENAME TO saved_sessions_0059`;
        await tx`CREATE TABLE public.sessions (LIKE public.saved_sessions_0059 INCLUDING ALL)`;
        await tx.unsafe(down).simple();
        await tx.unsafe(up).simple();
        await tx.unsafe(down).simple();
        await tx`INSERT INTO sessions SELECT ${a.token}, user_id,expires FROM saved_sessions_0059 WHERE user_id=${a.userId}`;
        await tx`INSERT INTO sessions(session_token,user_id,expires) VALUES (${wb},${a.userId},now()+interval '1 hour')`;
        await tx`INSERT INTO sessions(session_token,user_id,expires) VALUES (${oldToken},${a.userId},now()+interval '1 hour')`;
        await tx.unsafe(up).simple();
        const [extra] = await tx<
          { session_token: string }[]
        >`SELECT session_token FROM sessions WHERE session_token NOT IN (${key},${wb})`;
        migrated = extra?.session_token;
        await expect(
          tx.savepoint(async (sp) => {
            await sp.unsafe(down).simple();
          })
        ).rejects.toMatchObject({ code: "23514" });
        const [row] =
          await tx`SELECT s.expires=old.expires AS preserved, g.session_digest=${key.slice(3)} AS unchanged,
          public.cli_project_state_legacy(g,clock_timestamp())='active' AS active,
          EXISTS(SELECT FROM sessions WHERE session_token=${wb}) AS retained
        FROM sessions s JOIN saved_sessions_0059 old USING(user_id) JOIN cli_grants g USING(user_id)
        WHERE s.session_token=${key} AND g.id=${g.id}`;
        expect(row).toEqual({ preserved: true, unchanged: true, active: true, retained: true });
        await tx`SELECT set_config('app.tenant_id',${a.tenantId},true),set_config('app.user_id',${a.userId},true)`;
        const [deadlines] = await tx`SELECT cli_session_deadline(${key.slice(3)}) IS NOT NULL AS origin,
        cli_session_deadline(${originKey(wb).slice(3)}) IS NOT NULL AS channel`;
        expect(deadlines).toEqual({ origin: true, channel: true });
        throw rollback;
      })
    ).rejects.toBe(rollback);
    // 只取演练实际产出的第二个键，以迁移前的 Cookie 走 HTTP 登录边界。
    if (!migrated) throw Error("未回填旧登录");
    await f.admin`INSERT INTO sessions(session_token,user_id,expires) VALUES (${migrated},${a.userId},now()+interval '1 hour')`;
    const original = () => f.web(a, me, undefined, undefined, { Cookie: "nm.session=" + oldToken });
    expect((await original()).status).toBe(200);
    await f.logout(oldToken);
    expect((await original()).status).toBe(401);
    expect((await f.web(a, me)).status).toBe(200);
    expect((await f.cli(g.secret)).status).toBe(200);
  } finally {
    await f.close();
  }
});
