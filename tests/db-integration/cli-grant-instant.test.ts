/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：用网页 API 和真实数据库核对单书授权的等价截止、历史请求摘要与原号冲突。
 */
import { createHash } from "node:crypto";
import { afterAll, beforeAll, expect, it } from "vitest";
import { z } from "zod";
import { CliGrantSchema, createUuidV7, type CliGrantPeriod } from "@narrative-maestro/shared";
import { openCliFixture, type CliFixture } from "./cli-fixture.ts";
import { device, entry, grantKey, originHeaders, trusted } from "./cli-session-fixture.ts";

let f: CliFixture;
beforeAll(async () => {
  f = await openCliFixture();
});
afterAll(async () => {
  await f.close();
});

const headers = { ...originHeaders, "X-Maestro-Version": "3" };
const conflict = { status: 409, body: { error_code: "request.idempotency_conflict" } };
const grant = z.object({ data: CliGrantSchema });

// 固定字段按旧命令的键序排列，独立于当前的时间归一化与请求摘要实现。
function oldHash(key: string, command: object) {
  return createHash("sha256")
    .update(key.slice(0, key.indexOf(":")) + "\u0000" + JSON.stringify(command))
    .digest("hex");
}

async function fixture() {
  const a = await f.author();
  const p = entry("codex", "independent");
  const d = await device(f, "截止重放", p);
  const digest = createHash("sha256").update(a.token).digest("hex");
  await f.admin`SELECT public.cli_bind_device_account(${d.deviceId},${a.tenantId},${a.userId},${digest})`;
  const send = trusted(f, d);
  const begin = p.frame("pair.begin", { pair_code: p.code, mode: "independent" });
  expect((await send({ ...begin, v: 3 })).status).toBe(201);
  const createKey = grantKey();
  const extendKey = "cli.grant.extend:" + createUuidV7();
  const issue = (
    period?: CliGrantPeriod,
    changes: { question?: string; session_id?: string } = {},
    who = a
  ) => f.web(who, a.grants, { ...p.grant, ...changes, expected_grant_id: null, period }, createKey, headers);
  const createHashFor = (period?: CliGrantPeriod) =>
    oldHash(createKey, {
      allow: p.grant.allow,
      chapterId: null,
      expectedGrantId: null,
      materials: [],
      pairCode: p.code,
      pairSessionId: p.grant.session_id,
      period,
      projectId: a.project,
      question: p.grant.question,
      shared: true
    });
  const extend = (id: string, expected: string, expires: string, key = extendKey, who = a) =>
    f.web(
      who,
      a.grants + "/" + id + "/extend",
      { expected_expires_at: expected, expires_at: expires },
      key,
      headers
    );
  return { a, issue, extend, createKey, extendKey, createHashFor };
}

// 两个写入方向都测，避免原始请求恰好已是规范串而掩盖新行存错摘要。
function times() {
  const base = Math.floor(Date.now() / 1000) * 1000;
  const at = (hour: number, offset = 0) =>
    new Date(base + hour * 3600000 + offset * 60000).toISOString().slice(0, 19);
  const utc = (hour: number) => at(hour) + ".123Z";
  const local = (hour: number) => at(hour, 345) + ".123999999+05:45";
  const later = (hour: number) => at(hour) + ".124Z";
  return { utc, local, later };
}

it.each(["UTC", "偏移纳秒"])("单书首发%s，同号等价截止重放原快照，异参冲突", async (first) => {
  const { a, issue, extend } = await fixture();
  const { utc, local, later } = times();
  const start = first === "UTC" ? utc : local;
  const retry = first === "UTC" ? local : utc;
  const created = await issue({ until: start(1) });
  expect(created.status).toBe(201);
  const original = grant.parse(created.body).data;
  const id = original.grant_id;
  expect(original.expires_at).toBe(utc(1));
  const extended = await extend(id, start(1), start(2));
  expect(extended.status).toBe(200);
  const snapshot = grant.parse(extended.body).data;
  expect(snapshot.expires_at).toBe(utc(2));
  expect((await extend(id, utc(2), utc(3), "cli.grant.extend:" + createUuidV7())).status).toBe(200);
  expect(await issue({ until: retry(1) })).toMatchObject({ status: 201, body: { data: original } });
  for (const [from, to] of [
    [retry(1), start(2)],
    [start(1), retry(2)],
    [retry(1), retry(2)]
  ] as const)
    expect(await extend(id, from, to)).toMatchObject({ status: 200, body: { data: snapshot } });
  expect(await issue({ until: later(1) })).toMatchObject(conflict);
  expect(await issue({ until: retry(1) }, { question: "问题已变化" })).toMatchObject(conflict);
  expect(await extend(id, later(1), retry(2))).toMatchObject(conflict);
  expect(await extend(id, retry(1), later(2))).toMatchObject(conflict);
  expect(await extend(createUuidV7(), retry(1), retry(2))).toMatchObject(conflict);
  expect(
    await f.admin`SELECT id, expires_at=${utc(3)}::timestamptz AS unchanged FROM cli_grants
    WHERE tenant_id=${a.tenantId} AND user_id=${a.userId} AND project_id=${a.project}`
  ).toEqual([{ id, unchanged: true }]);
});

it("旧单书非规范截止摘要只兼容原命令，不按授权号或目标截止推测", async () => {
  const { a, issue, extend, createKey, extendKey, createHashFor } = await fixture();
  const { local, later } = times();
  const period = { until: local(1) };
  const original = grant.parse((await issue(period)).body).data;
  const id = original.grant_id;
  const expected = local(1);
  const expires = local(2);
  const snapshot = grant.parse((await extend(id, expected, expires)).body).data;
  for (const [key, hash] of [
    [createKey, createHashFor(period)],
    [extendKey, oldHash(extendKey, { expected, expires, id, projectId: a.project })]
  ] as const) {
    const result = await f.admin`UPDATE idempotency_keys SET request_hash=${hash}
      WHERE tenant_id=${a.tenantId} AND user_id=${a.userId} AND idempotency_key=${key}
        AND status='succeeded' AND request_hash<>${hash}`;
    expect(result.count).toBe(1);
  }
  expect(await issue(period)).toMatchObject({ status: 201, body: { data: original } });
  expect(await extend(id, expected, expires)).toMatchObject({ status: 200, body: { data: snapshot } });
  expect(await issue(period, { question: "另一请求" })).toMatchObject(conflict);
  expect(await issue(period, { session_id: createUuidV7() })).toMatchObject(conflict);
  expect(await extend(id, later(1), expires)).toMatchObject(conflict);
  const other = await f.author();
  const missing = { status: 404, body: { error_code: "cli.resource_not_found" } };
  expect(await issue(period, {}, other)).toMatchObject(missing);
  expect(await extend(id, expected, expires, extendKey, other)).toMatchObject(missing);
});

it.each(["省略周期", "八小时"])("单书%s保持原摘要，不能与其他周期混用", async (kind) => {
  const { a, issue, createKey, createHashFor } = await fixture();
  const period = kind === "八小时" ? { hours: 8 as const } : undefined;
  const first = await issue(period);
  expect(first.status).toBe(201);
  expect(
    await f.admin`SELECT request_hash FROM idempotency_keys WHERE tenant_id=${a.tenantId}
    AND user_id=${a.userId} AND idempotency_key=${createKey}`
  ).toEqual([{ request_hash: createHashFor(period) }]);
  expect(await issue(period)).toMatchObject({ status: 201, body: grant.parse(first.body) });
  expect(await issue(period ? undefined : { hours: 8 })).toMatchObject(conflict);
});
