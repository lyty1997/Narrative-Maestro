/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：使用真实系统事务和频控复核原站邀请、本人设密、重登和签发。
 */
import crypto, { createHash, randomBytes } from "node:crypto";
import { expect, it } from "vitest";
import { z } from "zod";
import { createUuidV7, workbenchApi } from "@narrative-maestro/shared";
import { createApp, type AppDeps } from "../../apps/api/src/app.ts";
import { loadAppConfig } from "../../apps/api/src/config/env.ts";
import { openCliFixture, type CliFixture } from "./cli-fixture.ts";
import { roles } from "./test-roles.ts";

const digest = (s: string) => createHash("sha256").update(s, "ascii").digest("hex");
const fresh = () => randomBytes(16).toString("base64url");
const password = fresh();
async function issue(f: CliFixture, email: string, who?: { userId: string; tenantId: string }) {
  const code = fresh();
  const [result] =
    await f.admin`SELECT public.issue_origin_invite(${email},${digest(code)},${who?.userId ?? null},${who?.tenantId ?? null}) AS issued`;
  if (!result?.["issued"]) throw Error("未能签发原站测试凭据");
  return code;
}
function client(f: CliFixture, admin?: string, origin = "http://localhost:13480") {
  const config = loadAppConfig({
    NODE_ENV: "production",
    SELF_HOSTED_ORIGIN: origin,
    AUTHOR_SETUP_ADMIN: admin
  });
  const app = createApp({ config, authService: f.authService, valkeyClient: f.valkeyClient } as AppDeps);
  return (path: string, body?: unknown, session = "", site = origin) =>
    app.request(origin + path, {
      method: body ? "POST" : "GET",
      headers: {
        origin: site,
        "content-type": "application/json",
        "sec-fetch-site": "same-origin",
        cookie: session,
        "x-csrf-token": /nm\.csrf=([^;]+)/u.exec(session)?.[1] ?? ""
      },
      ...(body ? { body: JSON.stringify(body) } : {})
    });
}
function cookies(res: Response) {
  const all = res.headers.getSetCookie();
  expect(all.length).toBe(2);
  expect(all.every((c) => c.includes("HttpOnly") && c.includes("Secure") && c.includes("SameSite=Lax"))).toBe(
    true
  );
  return all.map((c) => c.split(";")[0]).join("; ");
}
const setup = "/api/v1/account/author-setup";
const register = "/api/auth/register";
const login = "/api/auth/origin-login";
const activate = "/api/auth/origin-activate";
const me = "/api/v1/auth/me";
const production = it.skipIf(process.platform !== "linux" || typeof crypto.argon2 !== "function");
production("认证失败不签发会话，来源、体积和频控均先于凭据消费", async () => {
  const f = await openCliFixture();
  try {
    const email = createUuidV7() + "@example.test";
    const ticket = await issue(f, email);
    const body = { email, password, invite_code: ticket };
    const origin = "http://localhost:13483";
    const config = loadAppConfig({ NODE_ENV: "production", SELF_HOSTED_ORIGIN: origin });
    const unavailable = createApp({
      ...({ config, authService: f.authService } as AppDeps),
      valkeyClient: { eval: () => Promise.reject(Error("unavailable")) }
    });
    const send = client(f, undefined, origin);
    const request = async (site: string) =>
      await unavailable.request(origin + register, {
        method: "POST",
        headers: { origin, "content-type": "application/json", "sec-fetch-site": site },
        body: JSON.stringify(body)
      });
    for (const [result, expected] of [
      [await request("cross-site"), 403],
      [await request("same-origin"), 500],
      [await send(register, { ...body, password: "q".repeat(32769) }), 413],
      [await send(register + "?extra=1", body), 400],
      [await send("/api/auth/dev-login", { email, password }), 403]
    ] as const) {
      expect(result.status).toBe(expected);
      expect(result.headers.get("cache-control"), String(expected)).toBe("no-store");
      expect(result.headers.has("set-cookie")).toBe(false);
    }
    expect((await send(register, body)).status).toBe(200);
  } finally {
    await f.close();
  }
});
production("邀请只消费一次，重装 API 后由指定本人发码，退出用原站密码登录", async () => {
  const f = await openCliFixture();
  try {
    const email = createUuidV7() + "@example.test";
    const first = await issue(f, email);
    const invite = await issue(f, email);
    const enter = client(f);
    const body = { email, password, invite_code: invite };
    for (const path of [register, login, activate]) expect(workbenchApi("POST", path)).toBe(false);
    expect((await enter(register, body, "", "http://localhost:13481")).status).toBe(403);
    expect((await enter(register, { ...body, invite_code: first })).status).toBe(403);
    const both = await Promise.all([enter(register, body), enter(register, body)]);
    expect(both.map((r) => r.status).sort()).toEqual([200, 403]);
    const ok = both.find((r) => r.ok);
    if (!ok) throw Error("未注册");
    const session = cookies(ok);
    expect((await enter(setup, undefined, session)).status).toBe(404);
    const state = z
      .object({ data: z.object({ user: z.object({ id: z.uuid() }), tenant: z.object({ id: z.uuid() }) }) })
      .parse(await (await enter(me, undefined, session)).json()).data;
    const next = client(f, state.user.id + ":" + state.tenant.id);
    expect((await next(login, { email, password }, session)).status).toBe(409);
    expect(
      (
        await next(
          setup,
          { expected_user_id: state.user.id, expected_tenant_id: state.tenant.id, expected_version: null },
          session
        )
      ).status
    ).toBe(201);
    expect((await next("/api/auth/logout", {}, session)).status).toBe(200);
    expect((await next(me, undefined, session)).status).toBe(401);
    expect((await next(login, { email, password: fresh() })).status).toBe(401);
    const again = await next(login, { email, password });
    expect(again.status).toBe(200);
    expect(cookies(again) !== session).toBe(true);
    const disabled = createApp({
      config: loadAppConfig({ NODE_ENV: "production" }),
      authService: f.authService
    } as AppDeps);
    expect((await disabled.request(me, { headers: { cookie: cookies(again) } })).status).toBe(401);
    await f.admin`DELETE FROM origin_credentials WHERE user_id=${state.user.id}`;
    expect((await next(me, undefined, cookies(again))).status).toBe(401);
    const [row] =
      await f.admin`SELECT used_by=${state.user.id} AS used,NOT has_table_privilege(${roles.app},'invite_codes','SELECT') AS blocked FROM invite_codes WHERE digest=${digest(invite)}`;
    expect(row).toMatchObject({ used: true, blocked: true });
  } finally {
    await f.close();
  }
});
production("存量激活绑定指定账号和空间，错用途、过期、重放与重复签发均失败", async () => {
  const f = await openCliFixture();
  try {
    const a = await f.author();
    const [row] = await f.admin`SELECT email FROM users WHERE id=${a.userId}`;
    const email = z.email().parse(row?.["email"]);
    const site = "http://localhost:13482";
    const send = client(f, a.userId + ":" + a.tenantId, site);
    await expect(issue(f, email)).rejects.toThrow();
    const old = await issue(f, email, a);
    await f.admin`UPDATE invite_codes SET expires_at=clock_timestamp() WHERE digest=${digest(old)}`;
    expect((await send(activate, { email, password, activation_code: old })).status).toBe(401);
    const code = await issue(f, email, a);
    const input = { email, password, activation_code: code };
    // 升级前开发会话的 Cookie 与生产原站同名，不能成为生产凭据，也不能阻止激活。
    const legacy = "nm.session=" + a.token;
    expect((await send(me, undefined, legacy)).status).toBe(401);
    expect((await send(register, { email, password, invite_code: code })).status).toBe(403);
    expect((await client(f, a.userId + ":" + createUuidV7(), site)(activate, input)).status).toBe(401);
    expect((await send(activate, input, legacy)).status).toBe(200);
    expect((await send("/api/auth/logout", {}, legacy)).status).toBe(200);
    expect(!!(await f.authService.resolveSession(a.token))).toBe(true);
    expect((await send(activate, input)).status).toBe(401);
    await expect(issue(f, email, a)).rejects.toThrow();
    const limited = await send(login, { email, password });
    expect(limited.status).toBe(429);
    expect(limited.headers.has("set-cookie")).toBe(false);
  } finally {
    await f.close();
  }
});
