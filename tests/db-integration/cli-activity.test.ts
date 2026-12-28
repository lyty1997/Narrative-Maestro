/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：从真实登录及 CLI 跟踪原授权的存量截止、活动上报退役、重放与显式注销。
 */

import { originKey } from "./origin-session-fixture.ts";
import { afterAll, beforeAll, expect, it } from "vitest";
import { z } from "zod";
import { CLI_GRANT_ACTIVITY_PATH as path, createUuidV7 as uuid } from "@narrative-maestro/shared";
import { openCliFixture, type CliFixture } from "./cli-fixture.ts";
import { anotherLogin, book, issue, invalid, key, updated } from "./cli-activity-fixture.ts";

let f: CliFixture;
beforeAll(async () => {
  f = await openCliFixture();
});
afterAll(async () => {
  await f.close();
});

it("仅接收原网页登录、CSRF、正确的键和严格的单份授权，失败不透露归属", async () => {
  const a = await book(f),
    g = await issue(f, a),
    stranger = await book(f);
  const send = (body: unknown, k: string | undefined, headers?: Record<string, string>) =>
    f.web(a, path, body, k, headers);
  expect(await send(g.target, key(), { Cookie: "" })).toMatchObject({ status: 401, cache: "no-store" });
  expect(await send(g.target, key(), { "X-CSRF-Token": "wrong" })).toMatchObject({
    status: 403,
    cache: "no-store"
  });
  expect(await send(g.target, undefined)).toMatchObject({
    status: 400,
    body: { error_code: "request.idempotency_required" }
  });
  expect(await send(g.target, "cli.grant.end:" + uuid())).toMatchObject({
    status: 400,
    body: { error_code: "request.invalid_idempotency_key" }
  });
  for (const bad of [
    {},
    { scope: "project", grant_id: g.id },
    { ...g.target, scope: "catalog" },
    { ...g.target, session_id: uuid() },
    { ...g.target, ts: 1 },
    { ...g.target, text: "旧稿" }
  ]) {
    expect(await send(bad, key())).toMatchObject({
      status: 400,
      cache: "no-store",
      body: { error_code: "request.validation_failed" }
    });
  }
  const old = await g.state();
  expect(await g.touch(key(), stranger)).toMatchObject(updated(false));
  for (const bad of [
    { ...g.target, grant_id: uuid() },
    { ...g.target, project_id: uuid() },
    { scope: "catalog", grant_id: g.id }
  ]) {
    const result = await send(bad, key());
    expect(result).toMatchObject(updated(false));
    expect(z.object({ data: z.unknown() }).parse(result.body).data).toEqual({ updated: false });
  }
  expect(await g.state()).toEqual(old);
  expect((await f.cli(g.secret, "cli-grant-activity", g.target, key())).status).not.toBe(200);
});

it.each(["project", "catalog"] as const)(
  "%s 从签发到第 50 分钟活动，原授权和同名书都不因活动或重放延长",
  async (scope) => {
    const a = await book(f);
    const otherBook = uuid();
    await f.admin`INSERT INTO projects(id,tenant_id,title,template_id,git_repo_path)
 VALUES (${otherBook},${a.tenantId},'同名书','xuanhuan',${otherBook})`;
    const chosen = await issue(f, a, scope);
    const others = [
      await issue(f, a, "project", otherBook),
      await issue(f, a, scope === "project" ? "catalog" : "project")
    ];
    for (const g of [chosen, ...others]) {
      const start = await g.state();
      expect(start.last).toBe(start.issued);
      expect(start.full).toBe(true);
      await g.shift(50);
    }
    const old = await chosen.state(),
      rest = await Promise.all(others.map((g) => g.state()));
    const k = key(),
      another = await anotherLogin(f, a);
    expect(await chosen.touch(key(), another)).toMatchObject(updated(false));
    expect(await chosen.state()).toEqual(old);
    for (const target of [chosen, ...others, chosen]) {
      expect(await target.touch(k)).toMatchObject(updated(false));
    }
    expect(await chosen.touch(k, another)).toMatchObject(updated(false));
    expect((await f.cli(chosen.secret, "projects")).status).toBe(scope === "project" ? 200 : 401);
    expect(await chosen.state()).toEqual(old);
    expect(await Promise.all(others.map((g) => g.state()))).toEqual(rest);
    for (const g of [chosen, ...others]) {
      await g.shift(10);
      const ended = await g.state();
      expect(ended.live).toBe(false);
      expect(await g.touch(k)).toMatchObject(updated(false));
      expect(await g.state()).toEqual(ended);
      expect(await f.cli(g.secret, "projects")).toMatchObject(invalid);
    }
    expect(
      await f.admin`SELECT 1 FROM idempotency_keys WHERE tenant_id=${a.tenantId}
      AND user_id=${a.userId} AND operation_type='cli.grant.activity' AND idempotency_key=${k}`
    ).toHaveLength(0);
    expect(await f.web(a, chosen.grants)).toMatchObject({ body: { data: [{ state: "expired" }] } });
  }
);

it.each(["project", "catalog"] as const)(
  "%s 修改原登录截止不续期，退出后同一作者重登也不能重新激活",
  async (scope) => {
    const a = await book(f);
    const g = await issue(f, a, scope);
    await g.shift(50);
    await f.admin`UPDATE sessions SET expires=clock_timestamp()+interval '25 minutes' WHERE session_token=${originKey(a.token)}`;
    const old = await g.state();
    expect(await g.touch()).toMatchObject(updated(false));
    expect(await g.state()).toEqual(old);
    const second = await anotherLogin(f, a);
    await f.logout(a.token);
    expect((await g.touch()).status).toBe(401);
    expect(await g.touch(key(), second)).toMatchObject(updated(false));
    expect(await f.cli(g.secret)).toMatchObject(invalid);
    expect(await f.web(second, g.grants)).toMatchObject({ body: { data: [{ state: "session_ended" }] } });
  }
);
