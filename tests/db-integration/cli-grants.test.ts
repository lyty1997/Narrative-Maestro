/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：用真实授权竞争、失效登录和数据库回读核实一次配对始终限定本人本书。
 */

import { originKey } from "./origin-session-fixture.ts";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { rootLogger } from "../../apps/api/src/lib/logger.ts";
import { z } from "zod";
import { CliGrantSchema, createUuidV7 } from "@narrative-maestro/shared";
import { openCliFixture, pairing, type CliFixture } from "./cli-fixture.ts";
import { roles } from "./test-roles.ts";

let f: CliFixture;
beforeAll(async () => {
  f = await openCliFixture();
});
afterAll(async () => {
  await f.close();
});
const issued = z.object({ data: CliGrantSchema });
function key(op = "create"): string {
  return "cli.grant." + op + ":" + createUuidV7();
}
function grant(pair_code: string) {
  return { pair_code, question: "未授权展示的问题", materials: [], allow: [] };
}

describe("#411 单书授权", () => {
  it("参数名和误用的操作号前缀不会经验证异常拼进服务器日志", async () => {
    const a = await f.author(),
      p = pairing();
    const factory: { child(fields: object): typeof rootLogger } = rootLogger;
    vi.spyOn(factory, "child").mockReturnValue(rootLogger);
    const errors = vi.spyOn(rootLogger, "error").mockImplementation(() => undefined);
    expect((await f.web(a, a.grants, { ...grant(p.code), "private-draft-marker": true }, key())).status).toBe(
      400
    );
    expect((await f.web(a, a.grants, grant(p.code), "private-scope-marker:" + createUuidV7())).status).toBe(
      400
    );
    expect(errors.mock.calls).toHaveLength(2);
    expect(JSON.stringify(errors.mock.calls)).not.toContain("private-");
  });
  it("已开始的查询在等待作品锁时过期，释放锁后不能再返回书名", async () => {
    const a = await f.author(),
      p = pairing();
    expect((await f.web(a, a.grants, grant(p.code), key())).status).toBe(201);
    await f.admin`UPDATE cli_grants SET expires_at=clock_timestamp()+interval '2 seconds' WHERE pair_code=${p.code}`;
    let pending: ReturnType<CliFixture["cli"]> | undefined;
    await f.admin.begin(async (tx) => {
      await tx`SELECT id FROM projects WHERE id=${a.project} FOR UPDATE`;
      pending = f.cli(p.secret);
      // 必须先看见真实锁等待，否则仅验证了“请求发出前就过期”。
      for (let i = 0; i < 100; i++) {
        const [row] = await tx`SELECT EXISTS(SELECT FROM pg_stat_activity
            WHERE datname=current_database() AND pg_backend_pid()=ANY(pg_blocking_pids(pid))) AS waiting`;
        if (row?.["waiting"] === true) {
          await tx`SELECT pg_sleep_until(expires_at+interval '5 milliseconds') FROM cli_grants WHERE pair_code=${p.code}`;
          return;
        }
        await tx`SELECT pg_stat_clear_snapshot(),pg_sleep(0.01)`;
      }
      throw new Error("未观测到授权查询等待作品锁");
    });
    const result = await pending;
    expect(result?.status).toBe(401);
    expect(result?.body).toMatchObject({ error_code: "cli.grant_invalid" });
  });
  it("两窗抢码只成功一次，核实同一依据、角色权限、凭据摘要和撤权", async () => {
    const a = await f.author();
    const b = await f.author();
    const pair = pairing();
    const body = {
      ...grant(pair.code),
      chapter_id: a.chapter,
      materials: [{ kind: "draft", id: a.chapter, revision: 2 }],
      allow: ["review_note", "draft"]
    };
    const responses = await Promise.all([f.web(a, a.grants, body, key()), f.web(a, a.grants, body, key())]);
    expect(responses.map((x) => x.status).sort()).toEqual([201, 409]);
    expect(responses.find((x) => x.status === 409)?.body).toMatchObject({ error_code: "cli.pair_used" });
    const resource = issued.parse(responses.find((x) => x.status === 201)?.body).data;
    expect(resource).toMatchObject({
      state: "active",
      allow: body.allow,
      chapter_id: a.chapter,
      materials: body.materials,
      project_id: a.project
    });
    expect(Date.parse(resource.expires_at) - Date.parse(resource.created_at)).toBe(3600000);
    const status = await f.cli(pair.secret);
    expect(status).toMatchObject({ status: 200, cache: "no-store", body: { data: resource } });
    const serialized = JSON.stringify(status.body);
    for (const privateField of [pair.secret, pair.code, a.token, body.question, "只在原稿可见"])
      expect(serialized.includes(privateField)).toBe(false);
    expect(await f.cli(pair.code)).toMatchObject({ status: 401, body: { error_code: "cli.grant_invalid" } });
    expect((await f.cli(pair.secret, "status", undefined, undefined, { Cookie: a.cookie })).status).toBe(404);
    expect(await f.web(b, a.grants)).toMatchObject({ status: 404 });
    expect(await f.web(b, b.grants, body, key())).toMatchObject({ status: 404 });
    expect(await f.web(b, b.grants, grant(pair.code), key())).toMatchObject({
      status: 409,
      body: { error_code: "cli.pair_used" }
    });
    const [proof] =
      await f.admin`SELECT count(*)::int AS n,bool_and(session_digest=encode(sha256(convert_to(${a.token}::text,'UTF8')),'hex')
       AND pair_code=${pair.code} AND position(${pair.secret} in row_to_json(g)::text)=0 AND position(${a.token} in row_to_json(g)::text)=0
       AND target->>'draftRevision'='2') AS clean FROM cli_grants g WHERE basis_id=${resource.basis_id}`;
    expect(proof).toEqual({ n: 1, clean: true });
    const [rights] =
      await f.admin`SELECT has_table_privilege(${roles.system},'cli_grants','SELECT') AS system_read,
        has_table_privilege(${roles.app},'sessions','SELECT') AS app_read,has_column_privilege(${roles.app},'cli_grants','allowed','UPDATE') AS can_expand`;
    expect(rights).toEqual({ system_read: false, app_read: false, can_expand: false });
    const revoke = a.grants + "/" + resource.grant_id + "/revoke";
    expect(await f.web(b, revoke, {}, key("revoke"))).toMatchObject({ status: 404 });
    expect(await f.web(a, revoke, {}, key("revoke"))).toMatchObject({
      status: 200,
      body: { data: { state: "revoked" } }
    });
    expect(await f.cli(pair.secret)).toMatchObject({
      status: 401,
      body: { error_code: "cli.grant_invalid" }
    });
    expect(await f.web(a, a.grants, body, key())).toMatchObject({
      status: 409,
      body: { error_code: "cli.pair_used" }
    });
    expect(await f.web(a, a.grants)).toMatchObject({ status: 200, body: { data: [{ state: "revoked" }] } });
  });
  it("原登录退出、过期、作品软删均立即停止访问，不随新登录恢复", async () => {
    for (const reason of ["logout", "expired", "session", "project"]) {
      const a = await f.author();
      const p = pairing(),
        id = key(),
        body = grant(p.code);
      const first = await f.web(a, a.grants, body, id);
      expect(first).toMatchObject({ status: 201, cache: "no-store" });
      const data = issued.parse(first.body).data;
      expect(await f.web(a, a.grants, body, id)).toMatchObject({ status: 201, body: { data } });
      expect(await f.web(a, a.grants, { ...body, question: "换题" }, id)).toMatchObject({
        status: 409,
        body: { error_code: "request.idempotency_conflict" }
      });
      if (reason === "logout") {
        await f.logout(a.token);
        await f.admin`INSERT INTO sessions(session_token,user_id,expires) VALUES (${originKey(createUuidV7())},${a.userId},now()+interval '10 minutes')`;
      }
      if (reason === "session")
        await f.admin`UPDATE sessions SET expires=now()-interval '1 second' WHERE user_id=${a.userId}`;
      if (reason === "expired")
        await f.admin`UPDATE cli_grants SET created_at=created_at-interval '61 minutes',
          last_author_activity_at=last_author_activity_at-interval '61 minutes',expires_at=expires_at-interval '61 minutes' WHERE id=${data.grant_id}`;
      if (reason === "project") await f.admin`UPDATE projects SET deleted_at=now() WHERE id=${a.project}`;
      expect(await f.cli(p.secret)).toMatchObject({ status: 401, body: { error_code: "cli.grant_invalid" } });
    }
  });
  it("拒绝伪造、缺 CSRF、超限、错误版本和无依据审阅，同码仍可正确申请", async () => {
    const a = await f.author(),
      p = pairing(),
      body = grant(p.code);
    const m = { kind: "draft", id: a.chapter, revision: 2 };
    expect(await f.web(a, a.grants, body, key(), { Cookie: "" })).toMatchObject({ status: 401 });
    expect(await f.web(a, a.grants, body, key(), { "X-CSRF-Token": "wrong" })).toMatchObject({ status: 403 });
    for (const bad of [
      { tenant_id: a.tenantId },
      { question: " " },
      { question: "字".repeat(4001) },
      { materials: [m, m] },
      { allow: ["draft"] },
      { allow: ["discussion", "discussion"] },
      { chapter_id: a.chapter, allow: ["review_note"] },
      { materials: Array.from({ length: 17 }, () => ({ ...m, id: createUuidV7() })) }
    ]) {
      expect(await f.web(a, a.grants, { ...body, ...bad }, key())).toMatchObject({
        status: 400,
        body: { error_code: "request.validation_failed" }
      });
    }
    expect(await f.web(a, a.grants, { ...body, materials: [{ ...m, revision: 1 }] }, key())).toMatchObject({
      status: 409,
      body: { error_code: "cli.basis_changed" }
    });
    expect(await f.cli(p.secret)).toMatchObject({ status: 401 });
    expect(await f.web(a, a.grants, { ...body, question: "🌙".repeat(4000) }, key())).toMatchObject({
      status: 201
    });
  });
});
