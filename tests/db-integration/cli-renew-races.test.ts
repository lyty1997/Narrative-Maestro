/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：检验挑战归属、并发、原登录封顶、网页和交接抢先以及等锁跨过截止的真实结果。
 */

import { originKey } from "./origin-session-fixture.ts";
import { afterAll, beforeAll, expect, it } from "vitest";
import { createUuidV7 as uuid } from "@narrative-maestro/shared";
import { openCliFixture, type CliFixture } from "./cli-fixture.ts";
import { observe } from "./cli-lock-wait.ts";
import { ephemeral } from "../scripts/device-sample.ts";
import { sshFingerprint } from "../../packages/core/src/services/cli-device.ts";
import { legacyRenewal } from "./cli-renew-legacy.ts";
import { device } from "./cli-session-fixture.ts";
import { denied, invalid, Challenge, result, receipt, setup, testSigner } from "./cli-renew-fixture.ts";

let f: CliFixture;
beforeAll(async () => {
  f = await openCliFixture();
});
afterAll(async () => {
  await f.close();
});
const both = ["project", "catalog"] as const;

it.each(both)("%s 移除设备的禁用已提交，即使尚未清完也不能用先前的签名续期", async (scope) => {
  const g = await setup(f, scope);
  const original = { ...g.channel, fingerprint: sshFingerprint(ephemeral()) };
  await f.admin`UPDATE cli_devices SET ssh_key_fingerprint=${original.fingerprint} WHERE id=${original.deviceId}`;
  await g.shift();
  const c = await g.prepare();
  const before = await g.state();
  const inspect = async () =>
    (
      await f.admin`SELECT consumed_at IS NULL AS unused,challenge=decode(repeat('00',32),'hex') AS erased FROM cli_renewal_challenges WHERE id=${c.payload.challenge_id}`
    )[0];
  expect(await inspect()).toEqual({ unused: true, erased: false });
  expect(await f.cliService.pairing.disableDevice(original)).toBe(true);
  expect(await c.finish()).toMatchObject(invalid);
  expect(await g.status()).toMatchObject(invalid);
  expect(await g.ask()).toMatchObject(invalid);
  expect(await g.state()).toEqual(before);
  expect(await f.cliService.pairing.clearDevice(original)).toBe(true);
  expect(await inspect()).toEqual({ unused: true, erased: true });
  expect(await c.finish()).toMatchObject(invalid);
  expect(await g.state()).toEqual(before);
});

it.each(both)("%s 不接受助手的自报、其他密钥、另一设备、其他委托或换操作号", async (scope) => {
  const g = await setup(f, scope);
  await g.shift();
  const before = await g.state();
  const c = await g.prepare();
  const other = legacyRenewal(f, await device(f, "不同设备", g.p), scope === "catalog");
  const frame = g.p.frame("renew.confirm", c.payload);
  expect(await other(frame)).toMatchObject(invalid);
  expect(await legacyRenewal(f, { ...g.channel, entries: [] }, scope === "catalog")(frame)).toMatchObject(
    invalid
  );
  expect(await g.historical({ ...frame, session_id: uuid() })).toMatchObject(invalid);
  expect(await g.historical({ ...frame, proof: "A".repeat(43) })).toMatchObject(invalid);
  for (const extra of [
    { confirmed: true },
    { public_key: g.signer.publicKey },
    { device_id: g.channel.deviceId },
    { session_id: g.p.identity.session_id },
    { expires_at: c.challenge.expires_at }
  ])
    expect((await g.confirm({ ...c.payload, ...extra })).status).toBe(400);
  for (const change of [{ operation_id: uuid() }, { grant_id: uuid() }])
    expect(await g.confirm({ ...c.payload, ...change })).toMatchObject(denied);
  const swapped = await g.prepare();
  expect(await g.confirm({ ...swapped.payload, signature: c.payload.signature })).toMatchObject(denied);
  const altered = await g.prepare();
  expect(
    await g.confirm({ ...altered.payload, signature: testSigner().sign(altered.challenge.challenge) })
  ).toMatchObject(denied);
  const wrong = await g.prepare();
  expect(await g.confirm({ ...wrong.payload, challenge_id: c.challenge.challenge_id })).toMatchObject(denied);
  expect(await g.state()).toEqual(before);
  expect((await c.finish()).status).toBe(200);
  const after = await g.state();
  const changed = await g.confirm({ ...c.payload, signature: swapped.payload.signature });
  expect(changed).toMatchObject({ status: 409, body: { error_code: "request.idempotency_conflict" } });
  expect(await g.state()).toEqual(after);
});

it.each(both)("%s 网页抢先操作后旧挑战失效，原号不可再发，新的时窗仍须重新确认", async (scope) => {
  const g = await setup(f, scope);
  await g.shift();
  const c = await g.prepare();
  expect(await g.touch()).toMatchObject({ status: 200, body: { data: { updated: false } } });
  expect(await g.legacyTouch()).toEqual({ updated: true });
  const touched = await g.state();
  expect(await c.finish()).toMatchObject(denied);
  expect(await g.state()).toEqual(touched);
  await g.shift();
  expect(await g.ask(c.payload.operation_id)).toMatchObject(denied);
  const fresh = await g.prepare();
  expect(c.challenge.challenge_id === fresh.challenge.challenge_id).toBe(false);
  expect((await fresh.finish()).status).toBe(200);
});

it.each(both)("%s 无本人验证公钥时只许网页操作，原登录更早结束时不签发无法延长的挑战", async (scope) => {
  const no = await setup(f, scope, { hello: false });
  await no.shift();
  expect(await no.ask()).toMatchObject(denied);
  expect(await no.touch()).toMatchObject({ status: 200, body: { data: { updated: false } } });
  expect(await no.legacyTouch()).toEqual({ updated: true });
  const g = await setup(f, scope);
  await g.shift();
  await f.admin`UPDATE sessions SET expires=clock_timestamp()+interval '4 minutes' WHERE session_token=${originKey(g.a.token)}`;
  expect(await g.ask()).toMatchObject(denied);
  await f.admin`UPDATE sessions SET expires=clock_timestamp()+interval '8 minutes' WHERE session_token=${originKey(g.a.token)}`;
  const c = await g.prepare();
  const ack = result(await c.finish(), receipt);
  const [cap] =
    await f.admin`SELECT g.expires_at=s.expires AS matched FROM ${g.table} g JOIN sessions s ON s.user_id=g.user_id
 WHERE g.id=${g.grant_id} AND s.session_token=${originKey(g.a.token)}`;
  expect(cap?.["matched"]).toBe(true);
  expect(ack.expires_at).toBe(new Date((await g.state()).deadline).toISOString());
  await f.logout(g.a.token);
  expect(await c.finish()).toMatchObject(invalid);
});

it("单书交接后拒绝旧挑战，新授权不能使用原来的签名", async () => {
  const g = await setup(f, "project", { mode: "foreground" });
  await g.shift();
  const c = await g.prepare();
  const replacement = await setup(f, "project", { author: g.a, prior: g.grant_id });
  await replacement.shift();
  const before = await replacement.state();
  expect(await c.finish()).toMatchObject(invalid);
  expect(await replacement.confirm({ ...c.payload, grant_id: replacement.grant_id })).toMatchObject(denied);
  expect(await replacement.state()).toEqual(before);
});

it.each(both)("%s 同号同时申请不重建，两份有效挑战同时确认只延一次", async (scope) => {
  const g = await setup(f, scope);
  await g.shift();
  const op = uuid();
  const asks = await Promise.all([g.ask(op), g.ask(op)]);
  const replies = asks.map((r) => result(r, Challenge));
  expect(new Set(replies.map((c) => c.challenge_id)).size).toBe(1);
  const a = await g.prepare(op),
    b = await g.prepare();
  const outcomes = await Promise.all([a.finish(), b.finish()]);
  expect(outcomes.map((r) => r.status).sort()).toEqual([200, 403]);
  const [row] = await f.admin`SELECT count(*)::int AS total,count(consumed_at)::int AS used
 FROM cli_renewal_challenges WHERE session_id=${g.p.identity.session_id}`;
  expect(row).toEqual({ total: 2, used: 1 });
});

it.each(both)("%s 等待原授权锁跨过截止，已签名也不得消费", async (scope) => {
  const g = await setup(f, scope);
  await f.admin`UPDATE ${g.table} SET expires_at=clock_timestamp()+interval '2 seconds' WHERE id=${g.grant_id}`;
  const c = await g.prepare();
  expect(c.challenge.grant_expires_at).toBe(c.challenge.expires_at);
  const before = await g.state();
  let future: ReturnType<typeof c.finish> | undefined;
  await f.admin.begin(async (tx) => {
    await tx`SELECT id FROM ${g.table} WHERE id=${g.grant_id} FOR UPDATE`;
    future = c.finish();
    await observe(tx);
    await tx`SELECT pg_sleep_until(expires_at+interval '5 milliseconds') FROM ${g.table} WHERE id=${g.grant_id}`;
  });
  expect(await future).toMatchObject(invalid);
  expect(await g.state()).toEqual(before);
});

it("等到能消费时挑战已过期，授权尚未到期，原操作号也不能换取新挑战", async () => {
  const g = await setup(f, "catalog");
  await g.shift();
  const c = await g.prepare();
  const before = await g.state();
  const id = c.payload.challenge_id;
  await f.admin`UPDATE cli_renewal_challenges SET expires_at=clock_timestamp()+interval '2 seconds' WHERE id=${id}`;
  let future: ReturnType<typeof c.finish> | undefined;
  await f.admin.begin(async (tx) => {
    await tx`SELECT id FROM cli_renewal_challenges WHERE id=${id} FOR UPDATE`;
    future = c.finish();
    await observe(tx);
    await tx`SELECT pg_sleep_until(expires_at+interval '3 milliseconds') FROM cli_renewal_challenges WHERE id=${id}`;
  });
  expect(await future).toMatchObject(denied);
  expect(await g.ask(c.payload.operation_id)).toMatchObject(denied);
  expect(await g.state()).toEqual(before);
  expect((await g.status()).status).toBe(200);
});
