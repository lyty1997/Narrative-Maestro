/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：用独立作者、真实回环连接与租户数据库构造外部协作样本，避免调用平台模型。
 */

import { createHash, randomBytes } from "node:crypto";
import { once } from "node:events";
import { request, Server } from "node:http";
import { createAdaptorServer } from "../../apps/api/test/loopback.ts";
import postgres from "postgres";
import { z } from "zod";
import {
  createAuthService,
  createValkeyClient,
  loadValkeyConfigFromEnv,
  createDirectorMainTurnLeaseService,
  type DirectorMainTurnLeaseService,
  createCliService,
  createContentSafetyService,
  createDbClient,
  createIdempotentUnitOfWork,
  createPgTransactions,
  buildTenantDb,
  buildSystemDb,
  loadDbPoolConfigFromEnv,
  type GitContentStore,
  type TenantContext
} from "@narrative-maestro/core";
import { createUuidV7 } from "@narrative-maestro/shared";
import { createApp, type AppDeps } from "../../apps/api/src/app.ts";
import { loadAppConfig } from "../../apps/api/src/config/env.ts";
import {
  turnReceipt,
  grantResource,
  catalogResource,
  contributionReceipt
} from "../../apps/api/src/lib/wire/cli-mapper.ts";

export function pairing(): { secret: string; code: string } {
  const bytes = randomBytes(32);
  return {
    secret: bytes.toString("base64url"),
    code: createHash("sha256").update(bytes).digest("base64url")
  };
}
export interface CliAuthor extends TenantContext {
  readonly project: string;
  readonly chapter: string;
  readonly token: string;
  readonly cookie: string;
  readonly grants: string;
}
interface ResponseData {
  readonly headers?: Headers;
  readonly status: number;
  readonly body: unknown;
  readonly cache: string | null;
}
export interface CliFixture {
  readonly authService: AppDeps["authService"];
  setupFor: (author: CliAuthor) => (req: Request) => Promise<Response> | Response;
  readonly browser: {
    fetch: (req: Request) => Promise<Response> | Response;
    session: AppDeps["config"]["session"];
  };
  readonly cliDeps: Parameters<typeof createCliService>[0];
  readonly cliService: ReturnType<typeof createCliService>;
  readonly valkeyClient: NonNullable<AppDeps["valkeyClient"]>;
  readonly admin: postgres.Sql;
  readonly leaseService: DirectorMainTurnLeaseService;
  readonly origin: string;
  author: (title?: string) => Promise<CliAuthor>;
  web: (
    author: CliAuthor,
    path: string,
    body?: unknown,
    key?: string,
    headers?: Record<string, string>
  ) => Promise<ResponseData>;
  cli: (
    secret: string,
    path?: string,
    body?: unknown,
    key?: string,
    headers?: Record<string, string>
  ) => Promise<ResponseData>;
  logout: (token: string) => Promise<void>;
  close: () => Promise<void>;
}

// 同书的下一次独立授权须先从真实网页入口收回前一份。自动交接行为由单独的测试显式确认。
export async function revokeSingle(f: CliFixture, a: CliAuthor, id: string) {
  const response = await f.web(a, a.grants + "/" + id + "/revoke", {}, "cli.grant.revoke:" + createUuidV7());
  if (response.status !== 200) throw new Error("旧授权未能收回");
}

export async function openCliFixture(
  gitContentStore: Pick<GitContentStore, "getFile"> = {
    getFile: () => Promise.reject(new Error("意外读取章节"))
  },
  dropResponse?: (method: string, path: string, status: number) => boolean,
  localCliEnabled = true
): Promise<CliFixture> {
  // 服务、租约和连接按创建逆序释放。初始化中断也须关闭先前已就绪的资源。
  const disposers: (() => Promise<void>)[] = [];
  async function close(): Promise<void> {
    const errors: unknown[] = [];
    for (const dispose of disposers.splice(0).reverse()) {
      try {
        await dispose();
      } catch (error) {
        errors.push(error);
      }
    }
    if (errors.length) throw new AggregateError(errors, "未能回收本机协作测试资源");
  }
  try {
    const admin = postgres(z.url().parse(process.env["DATABASE_URL"]), { max: 3, onnotice: () => undefined });
    disposers.push(() => admin.end());
    const client = await createDbClient(loadDbPoolConfigFromEnv(process.env));
    disposers.push(() => client.close());
    const tx = createPgTransactions({ client, buildSystemDb, buildTenantDb });
    const authService = createAuthService({ ...tx, sessionTtlMs: 86400000 });
    const { withIdempotentUnitOfWork } = createIdempotentUnitOfWork(tx);
    const valkey = await createValkeyClient(loadValkeyConfigFromEnv(process.env), {
      logger: { info: () => undefined, warn: () => undefined, error: () => undefined }
    });
    disposers.push(() => valkey.close());
    const leaseService = createDirectorMainTurnLeaseService({ client: valkey });
    disposers.push(() => leaseService.close());
    const cliDeps: Parameters<typeof createCliService>[0] = {
      leaseService,
      toTurnSnapshot: turnReceipt,
      ...tx,
      contentSafetyService: createContentSafetyService([
        { term: "示例拦截词", category: "fixture", severity: "critical" }
      ]),
      toReceiptSnapshot: contributionReceipt,
      gitContentStore,
      withIdempotentUnitOfWork,
      toCatalogSnapshot: catalogResource,
      toGrantSnapshot: grantResource
    };
    const cliService = createCliService(cliDeps);
    disposers.push(() => cliService.closeContextReads());
    const config = loadAppConfig({ NODE_ENV: "test", LOCAL_CLI_ENABLED: String(localCliEnabled) });
    const deps = { config, authService, cliService } as AppDeps;
    const app = createApp({ ...deps, valkeyClient: valkey });
    const server = createAdaptorServer({
      async fetch(req, env) {
        const response = await app.fetch(req, env);
        // 真实 API 已经结束事务，在 HTTP 适配器写出前断开。观察者不接触请求头与正文。
        if (dropResponse?.(req.method, new URL(req.url).pathname, response.status) && "incoming" in env)
          env.incoming.socket.destroy();
        return response;
      },
      overrideGlobalObjects: false
    });
    if (!(server instanceof Server)) throw new Error("需要 HTTP 回环服务");
    disposers.push(async () => {
      if (server.listening) {
        const closed = once(server, "close");
        server.close();
        server.closeAllConnections();
        await closed;
      }
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("缺失测试回环端点");
    const origin = `http://127.0.0.1:${address.port}`;
    return {
      admin,
      setupFor(author) {
        const setup = createApp({
          ...deps,
          valkeyClient: valkey,
          config: { ...config, authorSetupAdmin: author.userId + ":" + author.tenantId }
        });
        return (req) => setup.fetch(req);
      },
      browser: { fetch: (req) => app.fetch(req), session: config.session },
      authService,
      leaseService,
      cliService,
      cliDeps,
      valkeyClient: valkey,
      origin,
      close,
      logout: (token) => authService.endSession(token),
      async author(title = "雾里来信") {
        const session = await authService.startSession({
          email: `${createUuidV7()}@example.test`,
          name: "作者"
        });
        const token = session.sessionToken;
        const owner = await authService.resolveSession(token);
        if (!owner) throw new Error("夹具登录失效");
        const tenantId = owner.tenant.id,
          userId = session.userId,
          project = createUuidV7(),
          chapter = createUuidV7(),
          volume = createUuidV7();
        await client.system`INSERT INTO projects(id,tenant_id,title,template_id,git_repo_path) VALUES (${project},${tenantId},${title},'xuanhuan',${project})`;
        await client.system`INSERT INTO volumes(id,tenant_id,project_id,volume_number,title,chapter_range) VALUES (${volume},${tenantId},${project},1,'第一卷','[1,10)')`;
        await client.system`INSERT INTO chapters(id,tenant_id,project_id,volume_id,chapter_number,title,draft_content_temp,draft_session_id,draft_updated_at,draft_revision)
          VALUES(${chapter},${tenantId},${project},${volume},1,'回声','只在原稿可见',${createUuidV7()},now(),2)`;
        return {
          userId,
          tenantId,
          project,
          chapter,
          token,
          cookie: `nm.session=${token}; nm.csrf=fixture`,
          grants: `/api/v1/projects/${project}/cli-grants`
        };
      },
      async web(author, path, body, key, headers) {
        const response = await app.request(path, {
          method: body === undefined ? "GET" : "POST",
          headers: {
            Cookie: author.cookie,
            "X-CSRF-Token": "fixture",
            "content-type": "application/json",
            ...(key ? { "Idempotency-Key": key } : {}),
            ...headers
          },
          ...(body === undefined ? {} : { body: JSON.stringify(body) })
        });
        return {
          headers: response.headers,
          status: response.status,
          cache: response.headers.get("cache-control"),
          body: response.headers.get("content-type")?.startsWith("application/json")
            ? ((await response.json()) as unknown)
            : null
        };
      },
      cli(secret, path = "status", body, key, headers) {
        return new Promise((resolve, reject) => {
          const data = body === undefined || Buffer.isBuffer(body) ? body : Buffer.from(JSON.stringify(body));
          const req = request(
            origin + "/api/cli/v1/" + path,
            {
              agent: false,
              method: data ? "POST" : "GET",
              headers: {
                Authorization: "Maestro " + secret,
                ...(data ? { "Content-Type": "application/json", "Content-Length": data.byteLength } : {}),
                ...(key ? { "Idempotency-Key": key } : {}),
                ...headers
              }
            },
            (res) => {
              const chunks: Buffer[] = [];
              res.on("data", (chunk: Buffer) => {
                chunks.push(chunk);
              });
              res.on("error", reject);
              res.on("end", () => {
                const raw = Buffer.concat(chunks).toString();
                try {
                  resolve({
                    status: res.statusCode ?? 0,
                    cache: res.headers["cache-control"] ?? null,
                    body: res.headers["content-type"]?.startsWith("application/json")
                      ? (JSON.parse(raw) as unknown)
                      : raw
                  });
                } catch {
                  reject(new Error("测试端点未返回有效 JSON"));
                }
              });
            }
          );
          req.on("error", reject);
          req.end(data);
        });
      }
    };
  } catch (error) {
    await close();
    throw error;
  }
}
