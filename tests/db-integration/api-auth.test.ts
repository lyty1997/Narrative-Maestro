/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：使用真实 PostgreSQL 验证认证 API的事务、权限与回归边界。
 */

/**
 * A.07甲 auth HTTP 全流程 真 PG 集成：用真 container（真 PG）+ createApp，经 Hono app.request 打通
 * dev-login → 下发 cookie → /api/v1/auth/me（auth-boundary 验 session + ensureDefaultTenant）。
 * 需 docker PG + db:migrate + db:roles；用 `pnpm test:db` 跑。
 *
 * 覆盖：① 未登录 → 401 ② 登录→两枚 cookie→/auth/me 返回 user/tenant/features ③ 独立客户端 tenant 幂等
 *      ④ 有效 session 拒绝热切换且不改 cookie ⑤ 凭证错误 → 401 且不改 cookie
 *      ⑥ 夹带未知字段（伪造 tenant_id）→ 400 ⑦ logout 后旧 session 失效并双清 cookie（#92）。
 */
import type { Hono } from "hono";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { createApp } from "../../apps/api/src/app.ts";
import { createUnexpectedDirectorSideService } from "../helpers/director-side-service.ts";
import { loadAppConfig } from "../../apps/api/src/config/env.ts";
import { buildContainer } from "../../apps/api/src/container.ts";
import type { Container } from "../../apps/api/src/container.ts";
import type { AppEnv } from "../../apps/api/src/types.ts";

const DEV_EMAIL = "dev@test.local";
const DEV_PASSWORD = "devpass-123";

const config = loadAppConfig({
  NODE_ENV: "test",
  AUTH_DEV_CREDENTIALS_ENABLED: "true",
  DEV_AUTH_EMAIL: DEV_EMAIL,
  DEV_AUTH_PASSWORD: DEV_PASSWORD,
  DEV_AUTH_NAME: "开发者"
});

let container: Container;
let app: Hono<AppEnv>;

beforeAll(async () => {
  // DB 连接来自 process.env（test-db.sh 注入）；auth 配置用上面显式 config（dev 凭证确定化）。
  // buildContainer 现会装配 GiteaClient（loadGiteaConfigFromEnv 要求 token）；本测试不碰建仓，
  // 故注入 dummy Gitea env 让 container 能装配起来（createGiteaClient 只建对象、不发网络）。
  const envWithGitea: Record<string, string | undefined> = {
    ...process.env,
    GITEA_BASE_URL: "http://127.0.0.1:3001",
    GITEA_ADMIN_TOKEN: "test-dummy-token",
    GITEA_ORG: "nm-platform"
  };
  container = await buildContainer(config, envWithGitea);
  app = createApp({
    authService: container.authService,
    projectService: container.projectService,
    chapterService: container.chapterService,
    materialService: container.materialService,
    ruleService: container.ruleService,
    outlineService: container.outlineService,
    directorService: container.directorService,
    directorSideService: createUnexpectedDirectorSideService(),
    writerGenerationService: container.writerGenerationService,
    reviewerService: container.reviewerService,
    config
  });
});

afterAll(async () => {
  await container.close();
});

interface LoginCookies {
  readonly session: string;
  readonly csrf: string;
}

// 从 Set-Cookie 抽指定 cookie 值，组成回传用的 Cookie header。
function extractIssuedCookie(res: Response, name: string): string {
  const sc = res.headers.getSetCookie().find((cookie) => cookie.startsWith(`${name}=`));
  if (sc === undefined) {
    throw new Error(`未在 Set-Cookie 找到 ${name}`);
  }
  const value = sc.slice(name.length + 1).split(";")[0];
  if (value === undefined || value.length === 0) {
    throw new Error(`${name} 值为空`);
  }
  return `${name}=${value}`;
}

async function devLogin(): Promise<LoginCookies> {
  const res = await app.request("/api/auth/dev-login", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ email: DEV_EMAIL, password: DEV_PASSWORD })
  });
  expect(res.status).toBe(200);
  return {
    session: extractIssuedCookie(res, config.session.cookieName),
    csrf: extractIssuedCookie(res, config.session.csrfCookieName)
  };
}

// 从 /auth/me 响应安全取 tenant.id（JSON.stringify + 正则，避开对 unknown 的不安全成员访问；
// me handler 输出 tenant:{ id 在首位 }，JSON 保序）。
async function meTenantId(cookie: string): Promise<string> {
  const res = await app.request("/api/v1/auth/me", { headers: { Cookie: cookie } });
  expect(res.status).toBe(200);
  const body: unknown = await res.json();
  const id = /"tenant":\{"id":"([^"]+)"/.exec(JSON.stringify(body))?.[1];
  if (id === undefined) {
    throw new Error("未能从 /auth/me 提取 tenant.id");
  }
  return id;
}

describe("A.07甲 auth HTTP 全流程 真 PG", () => {
  it("未登录 GET /api/v1/auth/me → 401 auth.session_expired", async () => {
    const res = await app.request("/api/v1/auth/me");
    expect(res.status).toBe(401);
    const body: unknown = await res.json();
    expect(body).toMatchObject({ error_code: "auth.session_expired" });
  });

  it("dev-login → cookie → /auth/me 返回 user/tenant/features", async () => {
    const cookies = await devLogin();
    expect(cookies.csrf).toMatch(/^nm\.csrf=.+/);
    const res = await app.request("/api/v1/auth/me", { headers: { Cookie: cookies.session } });
    expect(res.status).toBe(200);
    const body: unknown = await res.json();
    expect(body).toMatchObject({
      data: {
        user: { email: DEV_EMAIL },
        tenant: { role: "owner", plan: "free" },
        features: { graph_builder: false, stylist: false, import_analysis: false }
      }
    });
  });

  it("独立客户端登录同一 dev 账号：默认 tenant 幂等（同 tenant.id）", async () => {
    const id1 = await meTenantId((await devLogin()).session);
    const id2 = await meTenantId((await devLogin()).session);
    expect(id1).toBe(id2);
  });

  it("有效 session 携回 dev-login → 409 且不改 cookie，原 session 继续有效", async () => {
    const cookies = await devLogin();
    const res = await app.request("/api/auth/dev-login", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        Cookie: `${cookies.session}; ${cookies.csrf}`
      },
      body: JSON.stringify({ email: DEV_EMAIL, password: DEV_PASSWORD })
    });

    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ error_code: "auth.session_already_active", params: {} });
    expect(res.headers.getSetCookie()).toHaveLength(0);
    expect((await app.request("/api/v1/auth/me", { headers: { Cookie: cookies.session } })).status).toBe(200);
  });

  it("dev-login 凭证错误 → 401", async () => {
    const res = await app.request("/api/auth/dev-login", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ email: DEV_EMAIL, password: "wrong" })
    });
    expect(res.status).toBe(401);
    expect(res.headers.getSetCookie()).toHaveLength(0);
  });

  it("dev-login 夹带未知字段（伪造 tenant_id）→ 400 request.validation_failed", async () => {
    const res = await app.request("/api/auth/dev-login", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ email: DEV_EMAIL, password: DEV_PASSWORD, tenant_id: "forged" })
    });
    expect(res.status).toBe(400);
    const body: unknown = await res.json();
    expect(body).toMatchObject({ error_code: "request.validation_failed" });
  });

  it("logout 后旧 session → /auth/me 401，并同时过期 session/CSRF cookie", async () => {
    const cookies = await devLogin();
    expect((await app.request("/api/v1/auth/me", { headers: { Cookie: cookies.session } })).status).toBe(200);
    const out = await app.request("/api/auth/logout", {
      method: "POST",
      headers: { Cookie: `${cookies.session}; ${cookies.csrf}` }
    });
    expect(out.status).toBe(200);
    for (const name of [config.session.cookieName, config.session.csrfCookieName]) {
      const deleted = out.headers.getSetCookie().find((cookie) => cookie.startsWith(`${name}=`));
      expect(deleted).toContain(`${name}=;`);
      expect(deleted).toContain("Max-Age=0");
      expect(deleted).toContain("Path=/");
      expect(deleted).toContain("HttpOnly");
      expect(deleted).toContain("SameSite=Lax");
    }
    expect((await app.request("/api/v1/auth/me", { headers: { Cookie: cookies.session } })).status).toBe(401);
  });
});
