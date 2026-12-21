/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：以实际传输字节检验登记帧，以真实授权网页和共享存储检验预览边界。
 */

import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { openCliFixture, type CliFixture } from "./cli-fixture.ts";
import { entry, local, previewPath, originHeaders, grantKey } from "./cli-session-fixture.ts";
let f: CliFixture;
beforeAll(async () => {
  f = await openCliFixture();
});
afterAll(async () => {
  await f.close();
});
const versions = { "X-Maestro-Version": "2" };

it("只准直连的 v2 帧，既不接受原令牌也不接受自填设备", async () => {
  const p = entry();
  for (const headers of [
    {},
    { "X-Maestro-Version": "3" },
    { ...versions, Authorization: "Maestro " + p.code },
    { ...versions, "Idempotency-Key": grantKey() },
    { ...versions, "Content-Type": "text/plain" }
  ]) {
    expect((await local(f, p.begin, headers)).status).toBe(400);
  }
  expect((await local(f, p.begin, versions, "session?x=1")).status).toBe(400);
  for (const headers of [
    { Origin: "https://example.test" },
    { "X-Forwarded-For": "127.0.0.1" },
    { "X-Device-Id": p.identity.session_id }
  ]) {
    expect((await local(f, p.begin, { ...versions, ...headers })).status).toBe(404);
  }
  for (const frame of [
    { ...p.begin, device_id: p.identity.session_id },
    { ...p.begin, v: 1 },
    { ...p.begin, proof: p.code.slice(1) },
    p.frame("pair.begin", { ...p.registration, device_id: p.identity.session_id }),
    p.frame("status", { op: "pair.begin" }),
    p.frame("status", { session_id: p.identity.session_id }),
    p.frame("exit"),
    p.frame("pair.begin", { ...p.registration, assistant: "codex_subagent" }),
    Buffer.from([0xff, 0x7d])
  ]) {
    const result = await local(f, frame);
    expect(result).toMatchObject({
      status: 400,
      body: { error_code: "request.validation_failed" },
      cache: "no-store"
    });
    expect(JSON.stringify(result.body).includes(p.identity.proof)).toBe(false);
  }
  expect((await local(f, p.frame("status"))).status).toBe(401);
  expect((await local(f, p.begin)).status).toBe(201);
  const a = await f.author();
  expect((await f.web(a, a.grants, undefined, undefined, { "X-Maestro-Version": "99" })).status).toBe(400);
  expect(
    (await f.web(a, "/api/v1/cli-catalog-grants", undefined, undefined, { "X-Maestro-Version": "99" })).status
  ).toBe(400);
});

it("帧中字段不能重名，转义拼写和覆盖后恰好合法也不例外", async () => {
  const p = entry();
  const body = JSON.stringify(p.begin);
  const variants = [
    body.replace('{"v"', '{"v":1,"v"'),
    body.replace('{"v"', '{"\\u006fp":"status","v"'),
    body.replace('{"v"', '{"proof":"x","v"'),
    body.replace('{"v"', '{"payload":{},"v"'),
    body.replace('"assistant":', '"assistant":"external_agent","assistant":'),
    body.replace('{"v"', '{\n"v"')
  ];
  const statuses = [];
  for (const raw of variants) statuses.push((await local(f, raw)).status);
  expect(statuses).toEqual(variants.map(() => 400));
  expect((await local(f, p.frame("status"))).status).toBe(401);
});

it("小请求按原始 payload 检查 32 KiB，含外层的帧不能超过 4 MiB", async () => {
  const p = entry();
  expect((await local(f, p.begin)).status).toBe(201);
  const status = JSON.stringify(p.frame("status"));
  const padded = (size: number) => status.replace("{}", "{" + " ".repeat(size - 2) + "}");
  const at = await local(f, padded(32768));
  const over = await local(f, padded(32769));
  const full = await local(f, status.padEnd(4 * 1024 * 1024, " "));
  const tooLarge = await local(f, status.padEnd(4 * 1024 * 1024 + 1, " "));
  expect([at.status, over.status, full.status, tooLarge.status]).toEqual([200, 413, 200, 413]);
  for (const result of [over, tooLarge])
    expect(result.body).toMatchObject({ error_code: "request.body_too_large" });
});

it("网页核对只针对已登录同源的作者，按作者限频，查不到时不透露设备和申请", async () => {
  const a = await f.author(),
    other = await f.author(),
    p = entry();
  await local(f, p.begin);
  const view = (headers: Record<string, string> = {}, code = p.code) =>
    f.web(a, previewPath, { pair_code: code }, undefined, { ...originHeaders, ...headers });
  for (const headers of [
    { Origin: "" },
    { Origin: "null" },
    { Origin: "https://example.test" },
    { "Sec-Fetch-Site": "cross-site" },
    { "X-CSRF-Token": "bad" }
  ]) {
    expect(await view(headers)).toMatchObject({ status: 403, cache: "no-store" });
  }
  expect((await view({ Cookie: "" })).status).toBe(401);
  expect((await f.web(a, previewPath, { pair_code: p.code }, grantKey(), originHeaders)).status).toBe(400);
  const unknown = await view({}, entry().code);
  expect(unknown).toMatchObject({
    status: 401,
    cache: "no-store",
    body: { error_code: "cli.grant_invalid" }
  });
  expect(JSON.stringify(unknown.body)).not.toMatch(/session_id|device_name|assistant|pending_until/u);
  const key = "rl:cli-preview:user:" + a.userId;
  const run = (script: string) => f.valkeyClient.eval(script, [key], []);
  try {
    await run(
      "redis.call('HSET',KEYS[1],'tokens',0,'ts',tonumber(redis.call('TIME')[1])+10) return redis.call('EXPIRE',KEYS[1],61)"
    );
    const limited = await view({ "X-CSRF-Token": "bad" });
    await run("redis.call('HSET',KEYS[1],'tokens',0,'ts',tonumber(redis.call('TIME')[1])+10) return 1");
    expect((await view()).status).toBe(429);
    expect(limited).toMatchObject({
      status: 429,
      body: { error_code: "request.rate_limit_exceeded" },
      cache: "no-store"
    });
    expect(
      ["RateLimit-Limit", "RateLimit-Remaining", "Retry-After"].map((h) => limited.headers?.get(h))
    ).toEqual(["120", "0", "1"]);
    expect(await run("return redis.call('TTL',KEYS[1])")).toBeGreaterThan(0);
    expect((await f.web(other, previewPath, { pair_code: p.code }, undefined, originHeaders)).status).toBe(
      200
    );
    await run("return redis.call('HSET',KEYS[1],'ts',0)");
    expect((await view()).status).toBe(200);
    const outage = vi.spyOn(f.valkeyClient, "eval").mockRejectedValue(new Error("隔离的频控故障"));
    try {
      expect((await view()).status).toBe(200);
      expect((await view({}, entry().code)).status).toBe(401);
      expect((await view({ "X-CSRF-Token": "bad" })).status).toBe(403);
    } finally {
      outage.mockRestore();
    }
  } finally {
    await run("return redis.call('DEL',KEYS[1])");
  }
});
