/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：通过真实受信帧验证最小状态、两类授权的本人确认与旧入口隔离。
 */

import { beforeAll, afterAll, it, expect } from "vitest";
import { z } from "zod";
import { createUuidV7 as uuid } from "@narrative-maestro/shared";
import { openCliFixture, type CliFixture } from "./cli-fixture.ts";
import { local } from "./cli-session-fixture.ts";
import { setup, probe, denied, invalid, Challenge, receipt, result } from "./cli-renew-fixture.ts";
let f: CliFixture;
beforeAll(async () => {
  f = await openCliFixture();
});
afterAll(async () => {
  await f.close();
});
const retired = { status: 400, body: { error_code: "request.validation_failed" } };
const both = ["project", "catalog"] as const;
it.each(both)("%s 原连接只查本人确认所需字段，不改变原 status 或授权", async (scope) => {
  const g = await setup(f, scope);
  result(g.pending, z.strictObject({ state: z.literal("pending"), pending_until: z.iso.datetime() }));
  const before = await g.state();
  const minimal = await g.status();
  const binding = {
    session_id: g.p.identity.session_id,
    device_name: "续期测试",
    assistant: "antigravity",
    mode: "independent"
  };
  expect(minimal.status).toBe(200);
  expect(z.object({ data: z.unknown() }).parse(minimal.body).data).toEqual({
    scope,
    binding,
    grant_id: g.grant_id,
    expires_at: new Date(before.deadline).toISOString(),
    ...(scope === "project" && { title: "雾里来信" })
  });
  const normal = await g.live(g.p.frame("status"));
  if (scope === "catalog") expect(normal).toMatchObject(invalid);
  else expect(normal.status).toBe(200);
  expect(JSON.stringify(normal.body).includes(g.grant_id)).toBe(scope === "project");
  for (const bad of [
    { ...probe, grant_id: g.grant_id },
    { for_renewal: false },
    { ...probe, device_id: g.channel.deviceId }
  ])
    expect((await g.live(g.p.frame("status", bad))).status).toBe(400);
  expect((await local(f, g.p.frame("status", probe))).status).toBe(400);
  expect(await g.state()).toEqual(before);
});
it.each(both)("%s 最后五分钟才签发，取消不改期，同号同参只续一次，撤权后不交付回执", async (scope) => {
  const g = await setup(f, scope);
  expect(await g.ask()).toMatchObject(denied);
  await g.shift();
  const before = await g.state();
  const c = await g.prepare();
  const { operation_id } = c.payload;
  expect(result(await g.ask(operation_id), Challenge)).toEqual(c.challenge);
  expect(c.challenge.grant_expires_at).toBe(new Date(before.deadline).toISOString());
  expect(Buffer.from(c.challenge.challenge, "base64url").length).toBe(32);
  expect(await g.state()).toEqual(before);
  const other = await g.prepare();
  const ack = result(await c.finish(), receipt);
  const after = await g.state();
  expect(after.full).toBe(true);
  expect(after.advance).toBeGreaterThanOrEqual(55 * 60);
  expect(after.advance).toBeLessThan(56 * 60);
  expect(ack.expires_at).toBe(new Date(after.deadline).toISOString());
  expect(result(await c.finish(), receipt)).toEqual(ack);
  expect(await other.finish()).toMatchObject(denied);
  expect(await g.ask(operation_id)).toMatchObject(denied);
  expect(await g.state()).toEqual(after);
  // 保留 PostgreSQL 的微秒精度。两列在数据库内直接比较，不经 JavaScript Date 往返。
  const [row] = await f.admin`SELECT c.consumed_at=g.last_author_activity_at AS consumed,
  c.expires_at=c.created_at+interval '120 seconds' AS duration
  FROM cli_renewal_challenges c JOIN ${g.table} g ON g.id=c.grant_id AND g.pair_session_id=c.session_id
  WHERE c.id=${c.payload.challenge_id}`;
  expect(row).toEqual({ consumed: true, duration: true });
  const [saved] = await f.admin`SELECT response_status,response_body,operation_context FROM idempotency_keys
  WHERE tenant_id=${g.a.tenantId} AND operation_type='cli.grant.renew' AND idempotency_key=${"cli.grant.renew:" + operation_id}`;
  expect(saved).toEqual({ response_status: 200, response_body: ack, operation_context: null });
  expect((await g.revoke()).status).toBe(200);
  for (const res of [await c.finish(), await g.ask(), await g.status()]) expect(res).toMatchObject(invalid);
});
it("普通回环拒绝本人确认动作，助手不能自行填入已确认", async () => {
  const g = await setup(f, "project");
  const op = { operation_id: uuid(), grant_id: g.grant_id };
  const fake = { ...op, challenge_id: uuid(), signature: "AQ" };
  expect((await g.live(g.p.frame("renew.confirm", { ...fake, verified: true }))).status).toBe(400);
  for (const frame of [g.p.frame("renew.challenge", op), g.p.frame("renew.confirm", fake)])
    expect(await local(f, frame)).toMatchObject(retired);
});

it.each(both)("%s 已签名的旧挑战也不能通过现行入口延时或被消费", async (scope) => {
  const g = await setup(f, scope);
  await g.shift();
  const before = await g.state();
  const c = await g.prepare();
  for (const frame of [
    g.p.frame("status", probe),
    g.p.frame("renew.challenge", { grant_id: g.grant_id, operation_id: uuid() }),
    g.p.frame("renew.confirm", c.payload)
  ]) {
    expect(await g.live(frame)).toMatchObject(retired);
    expect(await local(f, frame)).toMatchObject(retired);
  }
  expect(await g.touch()).toMatchObject({ status: 200, body: { data: { updated: false } } });
  expect(await g.state()).toEqual(before);
  expect(
    await f.admin`SELECT consumed_at FROM cli_renewal_challenges WHERE session_id=${g.p.identity.session_id}`
  ).toEqual([{ consumed_at: null }]);
  expect((await g.revoke()).status).toBe(200);
  expect(await g.live(g.p.frame("renew.confirm", c.payload))).toMatchObject(retired);
});
