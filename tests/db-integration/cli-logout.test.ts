/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：独立委托退出只收回本次授权，原证明此后只能重查同一次结束回执。
 */

import { originKey } from "./origin-session-fixture.ts";
import { legacyCatalog } from "./cli-legacy-catalog.ts";
import { observe } from "./cli-lock-wait.ts";
import { it, expect } from "vitest";
import { z } from "zod";
import { createUuidV7, CliGrantSchema } from "@narrative-maestro/shared";
import { openCliFixture } from "./cli-fixture.ts";
import { entry, local, device, trusted, catalogKey, grantKey } from "./cli-session-fixture.ts";

it.each(["project", "catalog"] as const)(
  "%s 按适用入口退出或撤回、同号回查和另一份授权隔离",
  async (scope) => {
    const f = await openCliFixture();
    try {
      const a = await f.author();
      const p = entry("antigravity", "independent"),
        q = entry("codex", "independent");
      const remote = trusted(f, await device(f, "隔离设备", p, q));
      const send = scope === "project" ? (frame: object) => local(f, frame) : remote;
      expect((await send(p.begin)).status).toBe(201);
      const web =
        scope === "catalog"
          ? await legacyCatalog(
              f,
              a,
              { pair_code: p.code, session_id: p.identity.session_id, project_ids: [a.project] },
              catalogKey()
            )
          : await f.web(a, a.grants, p.grant, grantKey());
      expect(web.status).toBe(201);
      expect((await send(q.begin)).status).toBe(201);
      const b = await f.author();
      expect((await f.web(b, b.grants, q.grant, grantKey())).status).toBe(201);
      if (scope === "catalog") {
        // 历史许可无法提供助手身份，包括调用退出。由原作者在网页撤回。
        for (const frame of [
          p.frame("project.list"),
          p.frame("status"),
          p.frame("auth.logout", { operation_id: createUuidV7() })
        ]) {
          expect(await send(frame)).toMatchObject({ status: 401, body: { error_code: "cli.grant_invalid" } });
        }
        const id = z.object({ data: z.object({ grant_id: z.uuid() }) }).parse(web.body).data.grant_id;
        const revoke = () => f.web(a, "/api/v1/cli-catalog-grants/" + id + "/revoke", {}, key);
        const key = "cli.catalog.revoke:" + createUuidV7();
        for (let i = 0; i < 2; i++)
          expect(await revoke()).toMatchObject({
            status: 200,
            body: { data: { grant_id: id, state: "revoked" } }
          });
        expect((await send(q.frame("status"))).status).toBe(200);
        return;
      }
      const done = p.frame("auth.logout", { operation_id: createUuidV7() });
      const material = p.frame("context");
      expect((await send(material)).status).toBe(200);
      const before = await send(p.frame("status"));
      const wrong = await send({ ...done, proof: q.identity.proof });
      const still = await send(p.frame("status"));
      const result = await send(done);
      const replay = await send(done);
      const status = await send(p.frame("status"));
      const other = await send(q.frame("status"));
      const late = await send(p.frame("auth.logout", { operation_id: createUuidV7() }));
      expect.soft((await send(material)).status).toBe(401);
      const [record] =
        await f.admin`SELECT ended_at IS NOT NULL AS ended FROM cli_pair_sessions WHERE id=${p.identity.session_id}`;
      expect.soft(record?.["ended"]).toBe(true);
      expect([
        before.status,
        wrong.status,
        still.status,
        result.status,
        replay.status,
        status.status,
        other.status,
        late.status
      ]).toEqual([200, 401, 200, 200, 200, 401, 200, 401]);
      expect(result.body).toMatchObject({ data: { ended: true } });
      expect(replay.body).toMatchObject({ data: { ended: true } });
    } finally {
      await f.close();
    }
  }
);

async function active(
  f: Awaited<ReturnType<typeof openCliFixture>>,
  mode: "independent" | "foreground" = "independent"
) {
  const a = await f.author();
  const p = entry("antigravity", mode);
  const send = (frame: object) => local(f, frame);
  expect((await send(p.begin)).status).toBe(201);
  const reply = await f.web(a, a.grants, p.grant, grantKey());
  expect(reply.status).toBe(201);
  const grant = z.object({ data: CliGrantSchema }).parse(reply.body).data;
  return { a, p, send, grant, end: p.frame("auth.logout", { operation_id: createUuidV7() }) };
}

it("在委托和授权已改变后注入回执故障，原委托及已交成果保留", async () => {
  const f = await openCliFixture();
  try {
    const { p, send, grant, end } = await active(f);
    const operation_id = createUuidV7();
    expect(
      (
        await send(
          p.frame("submit", {
            basis_id: grant.basis_id,
            operation_id,
            executor: "antigravity",
            kind: "discussion",
            text: "虚构交回内容"
          })
        )
      ).status
    ).toBe(201);
    const receipt = p.frame("receipt", { operation_id });
    await f.admin`CREATE SEQUENCE cli_end_observed`;
    await f.admin`CREATE FUNCTION public.test_end_failure() RETURNS trigger LANGUAGE plpgsql
 SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $fn$ BEGIN
 IF NEW.operation_type='cli.grant.end' AND NEW.status='succeeded'
 AND EXISTS(SELECT FROM public.cli_grants g JOIN public.cli_pair_sessions p ON g.pair_session_id=p.id
  WHERE g.id=NEW.resource_id AND p.ended_at IS NOT NULL AND g.revoked_at IS NOT NULL) THEN
   PERFORM nextval('public.cli_end_observed');
   RAISE EXCEPTION 'fixture fault';
 END IF;
 RETURN NEW;
 END $fn$`;
    await f.admin`CREATE TRIGGER zz_end_failure BEFORE UPDATE ON idempotency_keys
    FOR EACH ROW EXECUTE FUNCTION public.test_end_failure()`;
    try {
      const result = await send(end);
      expect(result.status).toBe(500);
      expect((await f.admin`SELECT is_called FROM cli_end_observed`)[0]).toEqual({ is_called: true });
      expect(JSON.stringify(result.body)).not.toContain("fixture fault");
      expect((await send(p.frame("context"))).status).toBe(200);
      expect((await send(receipt)).status).toBe(200);
    } finally {
      await f.admin`DROP TRIGGER zz_end_failure ON idempotency_keys`;
      await f.admin`DROP FUNCTION public.test_end_failure()`;
      await f.admin`DROP SEQUENCE cli_end_observed`;
    }
    expect((await send(p.frame("auth.logout", { operation_id: createUuidV7() }))).status).toBe(200);
    expect((await send(receipt)).status).toBe(401);
    expect(
      (
        await f.admin`SELECT count(*)::int AS n FROM cli_contributions WHERE grant_id=${grant.grant_id} AND operation_id=${operation_id}`
      )[0]
    ).toEqual({ n: 1 });
  } finally {
    await f.close();
  }
});

it("等待原登录锁期间过期，页面后续同书授权不会被迟到退出收回", async () => {
  const f = await openCliFixture();
  try {
    const { a, p, send, end } = await active(f);
    const ref = p.identity.session_id;
    await f.admin`UPDATE cli_grants SET expires_at=clock_timestamp()+interval '2 seconds' WHERE pair_session_id=${ref}`;
    let pending: ReturnType<typeof send> | undefined;
    await f.admin.begin(async (tx) => {
      await tx`SELECT 1 FROM sessions WHERE session_token=${originKey(a.token)} FOR UPDATE`;
      pending = send(end);
      await observe(tx);
      await tx`SELECT pg_sleep_until(expires_at+interval '3 milliseconds') FROM cli_grants WHERE pair_session_id=${ref}`;
    });
    expect((await pending)?.status).toBe(401);
    const [row] = await f.admin`SELECT ended_at IS NULL AS intact FROM cli_pair_sessions WHERE id=${ref}`;
    expect(row?.["intact"]).toBe(true);
    const q = entry("codex", "independent");
    expect((await send(q.begin)).status).toBe(201);
    expect((await f.web(a, a.grants, q.grant, grantKey())).status).toBe(201);
    expect((await send(end)).status).toBe(401);
    expect((await send(q.frame("context"))).status).toBe(200);
  } finally {
    await f.close();
  }
});

it("拒绝以独立退出指令结束前台、伪造授权编号和非原号查回，短时窗口到点失效", async () => {
  const f = await openCliFixture();
  try {
    const before = await active(f, "foreground");
    expect((await before.send(before.end)).status).toBe(401);
    expect((await before.send(before.p.frame("context"))).status).toBe(200);
    const { p, send, end } = await active(f);
    for (const input of [{ ...end.payload, grant_id: createUuidV7() }, {}, { operation_id: "bad" }])
      expect((await send(p.frame("auth.logout", input))).status).toBe(400);
    expect((await send(end)).status).toBe(200);
    expect((await send(end)).status).toBe(200);
    await f.admin`UPDATE cli_pair_sessions SET ended_at=clock_timestamp()-interval '60 seconds' WHERE id=${p.identity.session_id}`;
    expect((await send(end)).status).toBe(401);
  } finally {
    await f.close();
  }
});
