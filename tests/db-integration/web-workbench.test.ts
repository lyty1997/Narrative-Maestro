/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：由生产装配、真实工作台登录、PG 与 Valkey 对照原站和跨机编辑及争锁结果。
 */
import crypto from "node:crypto";
import { once } from "node:events";
import { PassThrough } from "node:stream";
import { it, expect } from "vitest";
import { z } from "zod";
import { createUuidV7 as uuid, WEB_LOGIN, WEB_LOGOUT, WEB_ME, WEB_REF } from "@narrative-maestro/shared";
import { createApp } from "../../apps/api/src/app.ts";
import { buildContainer } from "../../apps/api/src/container.ts";
import { loadAppConfig } from "../../apps/api/src/config/env.ts";
import { authorRoute } from "../../apps/api/src/cli/web-adapter.ts";
import { loopbackFetch, withWorkbenchLink } from "../helpers/workbench-link.ts";
import { workbenchWorker } from "../helpers/workbench-worker.ts";
import { openCliFixture } from "./cli-fixture.ts";
import { entry, grantKey, previewPath, trusted } from "./cli-session-fixture.ts";
import { webDevice } from "./web-device-fixture.ts";
import { apiPhase } from "../../scripts/cross-machine/workbench-stages.ts";
import { stdio } from "../../scripts/native/mcp.ts";

const apiReply = z.object({
  data: z.unknown().optional(),
  error_code: z.string().optional(),
  params: z.object({ dependency: z.string().optional() }).optional()
});
const resource = z.object({ id: z.uuid() });
function windowCall(port: MessagePort) {
  return async (path: string, method = "GET", input?: object, key?: string, logoutEpoch = uuid()) => {
    const { port1, port2 } = new MessageChannel();
    let timeout: ReturnType<typeof setTimeout> | undefined;
    try {
      const raw = await new Promise<unknown>((resolve, reject) => {
        timeout = setTimeout(() => {
          port1.postMessage("cancel");
          reject(Error("工作台响应超时"));
        }, 6000);
        port1.onmessage = (msg) => {
          resolve(msg.data);
        };
        port.postMessage(
          {
            path,
            method,
            headers: {
              ...(key && { "idempotency-key": key }),
              ...(path.endsWith("/cli-grants") && { "x-maestro-version": "3" })
            },
            body: JSON.stringify(input),
            ...(path === WEB_LOGOUT && { logoutEpoch })
          },
          [port2]
        );
      });
      if (!raw) throw Error("工作台未收到响应 " + method);
      const { status, text } = z.object({ status: z.number(), text: z.string() }).parse(raw);
      return { status, ...apiReply.parse(JSON.parse(text)) };
    } finally {
      clearTimeout(timeout);
      port1.close();
      port2.close();
    }
  };
}

// 在内存中连接真实 MCP stdio 及写作机 v3 入口，只用夹具代替设备上的密钥存储与 SSH。
async function mcpContext(project: string, read: () => Promise<{ status: number; body: unknown }>) {
  const input = new PassThrough(),
    output = new PassThrough();
  let status = 0;
  const done = stdio(
    "1.0.0",
    async (name, args) => {
      if (name !== "context" || args["project_id"] !== project) throw Error();
      const result = await read();
      status = result.status;
      const { data, error_code } = apiReply.parse(result.body);
      return error_code ? { error_code } : data;
    },
    input,
    output
  );
  try {
    const reply = once(output, "data", { signal: AbortSignal.timeout(5000) });
    input.write(
      JSON.stringify({
        id: 1,
        jsonrpc: "2.0",
        method: "tools/call",
        params: {
          name: "maestro_context",
          arguments: { project_id: project },
          _meta: {
            "io.modelcontextprotocol/protocolVersion": "2026-07-28",
            "io.modelcontextprotocol/clientCapabilities": {}
          }
        }
      }) + "\n"
    );
    const [chunk] = (await reply) as [Buffer];
    const { result } = z
      .object({
        result: z.object({
          isError: z.boolean().optional(),
          structuredContent: z.unknown().optional(),
          content: z.array(z.object({ text: z.string() })).length(1)
        })
      })
      .parse(JSON.parse(chunk.toString()));
    const body = apiReply.parse(JSON.parse(result.content[0]?.text ?? ""));
    if (result.isError) {
      expect(result.structuredContent === undefined && body.data === undefined).toBe(true);
      expect(body.error_code).toBe("cli.grant_invalid");
      expect(status).toBe(401);
    } else {
      expect(status).toBe(200);
      expect(!!body.data && !!result.structuredContent).toBe(true);
    }
    return status;
  } finally {
    input.end();
    await done;
    output.destroy();
  }
}

it
  .skipIf(typeof crypto.argon2 !== "function")
  .each(["未送达", "回执丢失", "自然过期", "通道完好未受理", "通道完好已执行"] as const)(
  "工作台跨页退出与原登录八小时委托的 MCP 取材 %s",
  async (fault) => {
    const f = await openCliFixture();
    try {
      const { a, binding, setup, email, password, device } = await webDevice(f);
      const otherProject = uuid();
      await f.admin`INSERT INTO projects(id,tenant_id,title,template_id,git_repo_path)
        VALUES (${otherProject},${a.tenantId},'独立对照','xuanhuan',${otherProject})`;
      const routes = (["GET", "POST"] as const).map((method) =>
        authorRoute(method, f.browser.fetch, f.browser.session)
      );
      await withWorkbenchLink(
        routes,
        () => binding,
        async ({ site }) => {
          const send = loopbackFetch(site);
          let original: string | null = null;
          let retries = 0;
          let same = false;
          const open = workbenchWorker(async (path, init) => {
            if (path !== WEB_LOGOUT) return send(path, init);
            const ref = new Headers(init.headers).get(WEB_REF);
            if (++retries === 1) {
              original = ref;
              if (fault === "回执丢失" || fault === "通道完好已执行") {
                const received = await send(path, init);
                await received.arrayBuffer();
              }
              if (fault.startsWith("通道完好")) return Response.json({ data: { ok: false } });
              throw Error("模拟丢失");
            }
            same = !!original && ref === original;
            return send(path, init);
          });
          const first = open(),
            second = open(),
            independent = workbenchWorker(send)();
          const one = windowCall(first.port1),
            resume = windowCall(second.port1),
            other = windowCall(independent.port1);
          try {
            expect((await one(WEB_LOGIN, "POST", { email, password, setup_code: setup })).status).toBe(200);
            expect((await other(WEB_LOGIN, "POST", { email, password })).status).toBe(200);
            const grant = async (call: typeof one, project: string) => {
              const p = entry("codex", "independent");
              const request = (op: string, fields: object = {}) =>
                trusted(f, device)({ ...p.frame(op, fields), v: 3 });
              expect((await request("pair.begin", { pair_code: p.code, mode: "independent" })).status).toBe(
                201
              );
              const created = await call(
                "/api/v1/projects/" + project + "/cli-grants",
                "POST",
                {
                  ...p.grant,
                  expected_grant_id: null,
                  period: { hours: 8 }
                },
                grantKey()
              );
              expect(created.status).toBe(201);
              return () => mcpContext(project, () => request("context"));
            };
            const originalRead = await grant(one, a.project);
            const independentRead = await grant(other, otherProject);
            expect(await originalRead()).toBe(200);
            expect(await independentRead()).toBe(200);
            if (fault === "未送达") {
              const refused = await one(previewPath, "POST", { pair_code: entry().code });
              expect([refused.status, refused.error_code]).toEqual([401, "cli.grant_invalid"]);
              expect((await resume(WEB_ME)).status).toBe(200);
            }
            if (fault === "自然过期") {
              const updated =
                await f.admin`UPDATE sessions s SET expires=clock_timestamp()-interval '1 second'
              FROM cli_grants g WHERE g.project_id=${a.project} AND s.user_id=g.user_id
                AND g.session_digest=encode(sha256(convert_to(s.session_token,'UTF8')),'hex')`;
              expect(updated.count).toBe(1);
              expect((await resume(WEB_ME)).status).toBe(401);
              expect(await originalRead()).toBe(200);
              expect(retries).toBe(0);
            } else {
              const epoch = uuid();
              await expect(one(WEB_LOGOUT, "POST", undefined, undefined, epoch)).rejects.toThrow(
                "未收到响应"
              );
              const before = fault === "未送达" || fault === "通道完好未受理" ? 200 : 401;
              expect(await originalRead()).toBe(before);
              first.port1.close();
              first.port2.close();
              if (fault.startsWith("通道完好")) {
                expect((await resume(WEB_LOGOUT, "POST", undefined, undefined, epoch)).status).toBe(200);
                expect((await resume(WEB_ME)).status).toBe(401);
                expect(await originalRead()).toBe(401);
                expect([retries, same]).toEqual([2, true]);
              } else {
                await expect(resume(WEB_LOGOUT, "POST", undefined, undefined, epoch)).rejects.toThrow(
                  "未收到响应"
                );
                await expect(resume(WEB_ME)).rejects.toThrow("未收到响应");
                expect(await originalRead()).toBe(before);
                expect(retries).toBe(1);
              }
            }
            expect((await other(WEB_ME)).status).toBe(200);
            expect(await independentRead()).toBe(200);
            const [row] =
              await f.admin`SELECT count(*)::int AS total, count(revoked_at)::int AS revoked FROM cli_grants
            WHERE project_id IN (${a.project},${otherProject}) AND period_kind='creation'`;
            expect(row).toMatchObject({
              total: 2,
              revoked: fault === "自然过期" || fault === "未送达" ? 0 : 1
            });
          } finally {
            for (const page of [first, second, independent]) {
              page.port1.close();
              page.port2.close();
            }
          }
        }
      );
    } finally {
      await f.close();
    }
  },
  20000
);

it.skipIf(typeof crypto.argon2 !== "function")(
  "工作台编辑与原站差分，真实租约冲突跨 Worker 仍为 423",
  async () => {
    const config = loadAppConfig({ NODE_ENV: "test" });
    // 这里只在空章争锁。Git 与模型在锁之后，不能产生任何文件和计量。
    const services = await buildContainer(config, {
      ...process.env,
      LLM_PROVIDER: "mock",
      GITEA_BASE_URL: "http://127.0.0.1:1",
      GITEA_ADMIN_TOKEN: "test-dummy-token",
      GITEA_ORG: "nm-platform"
    });
    try {
      const f = await openCliFixture();
      try {
        const app = createApp({ ...services, config });
        const { a, binding, email, password, setup } = await webDevice(f);
        const direct = async (path: string, input?: object, key?: string) => {
          const res = await app.request(path, {
            method: input ? "POST" : "GET",
            headers: {
              cookie: a.cookie,
              "x-csrf-token": "fixture",
              "content-type": "application/json",
              accept: path.endsWith("/generate") ? "text/event-stream" : "application/json",
              ...(key ? { "idempotency-key": key } : {})
            },
            ...(input ? { body: JSON.stringify(input) } : {})
          });
          return { status: res.status, ...apiReply.parse(await res.json()) };
        };
        const p = "/api/v1/projects/" + a.project;
        const volume = z
          .uuid()
          .parse((await f.admin`SELECT volume_id FROM chapters WHERE id=${a.chapter}`)[0]?.["volume_id"]);
        const rule = await direct(
          p + "/rules",
          { chapter_number: 2, volume_id: volume, detailed_outline: "雨过天晴" },
          "rule.create:" + uuid()
        );
        const created = await direct(
          p + "/chapters",
          { chapter_number: 2, title: "清晨" },
          "chapter.create:" + uuid()
        );
        expect([rule.status, created.status]).toEqual([201, 201]);
        const id = resource.parse(created.data).id;
        const root = "/api/v1/chapters/" + id;
        const parts = (["GET", "POST", "PATCH"] as const).map((method) =>
          authorRoute(method, (req) => app.fetch(req), config.session)
        );
        const owner = async () => {
          const actor = await services.cliService.pairing.webOwner(binding.device, binding.fingerprint);
          return actor?.userId === binding.account && actor.tenantId === binding.tenant ? binding : undefined;
        };
        await withWorkbenchLink(parts, owner, async ({ site }) => {
          const page = workbenchWorker(loopbackFetch(site))();
          const call = windowCall(page.port1);
          try {
            expect((await call(WEB_ME)).status).toBe(401);
            expect((await call(WEB_LOGIN, "POST", { email, password, setup_code: setup })).status).toBe(200);
            const probe = async (query: string) => {
              const path = root + "/workbench?" + query;
              const view = await call(path);
              expect(view.status).toBe(200);
              expect(view).toEqual(await direct(path));
              return view.data;
            };
            for (const order of [
              ["include_draft_eligibility=true", "include_adoptions=true"],
              ["include_adoptions=true", "include_draft_eligibility=true"]
            ]) {
              for (const query of order) {
                const result = await probe(query);
                expect(result).toMatchObject(
                  query.startsWith("include_adoptions") ? { last_adoption: null } : { draft_editable: true }
                );
              }
            }
            const held = await services.chapterStreamLeaseService.acquire(a.tenantId, id);
            if (!held.acquired) throw Error("未获得隔离测试租约");
            try {
              const command = {
                chapter_revision: 1,
                rule_id: resource.parse(rule.data).id,
                rule_revision: 1
              };
              const fromApi = await direct(root + "/generate", command, "chapter.generate:" + uuid());
              const fromPage = await call(root + "/generate", "POST", command, "chapter.generate:" + uuid());
              expect(fromApi).toMatchObject({ status: 423, error_code: "chapter.streaming_locked" });
              expect(fromPage).toEqual(fromApi);
              expect(await services.chapterStreamLeaseService.isOwner(held.lease)).toBe(true);
            } finally {
              await services.chapterStreamLeaseService.release(held.lease);
            }
            const input = {
              draft_revision: 1,
              chapter_revision: 1,
              base_git_ref: null,
              draft_session_id: uuid(),
              client_updated_at: new Date().toISOString(),
              draft_content_temp: "独立回归"
            };
            const patch = await call(root + "/draft", "PATCH", input);
            expect(patch.status).toBe(200);
            expect(await probe("include_draft_eligibility=true")).toMatchObject({
              draft: { draft_revision: 2 }
            });
            expect(await call(root + "/draft", "PATCH", input)).toMatchObject({ status: 409 });
            expect((await call(WEB_LOGOUT, "POST", {})).status).toBe(200);
            // 退出后工作台在发送前拒绝旧业务，不能匿名试发到原地址。
            await expect(call(root + "/workbench?include_draft_eligibility=true")).rejects.toThrow(
              "未收到响应"
            );
            expect((await direct(root + "/draft")).status).toBe(200);
            expect(
              (
                await f.admin`select count(*)::int n from llm_usage_events where project_id=${a.project}`
              )[0]?.["n"]
            ).toBe(0);
          } finally {
            page.port1.close();
            page.port2.close();
          }
        });
      } finally {
        await f.close();
      }
    } finally {
      await services.close();
    }
  },
  20000
);

it.skipIf(typeof crypto.argon2 !== "function")(
  "分段验收在同一设备重登，生产额度拒绝、模拟争锁、恢复生产后仍拒绝",
  async () => {
    const f = await openCliFixture();
    try {
      const { a, binding, email, password, setup } = await webDevice(f);
      const volume = z
        .uuid()
        .parse((await f.admin`SELECT volume_id FROM chapters WHERE id=${a.chapter}`)[0]?.["volume_id"]);
      const project = "/api/v1/projects/" + a.project;
      let target: { chapter: string; rule: string } | undefined;
      for (const stage of ["production", "creative", "production"] as const) {
        const env = apiPhase(stage, true);
        const config = loadAppConfig(env);
        expect(config.devCredentials.enabled).toBe(false);
        expect(config.authorSetupAdmin).toBeUndefined();
        const services = await buildContainer(config, {
          ...process.env,
          ...env,
          GITEA_BASE_URL: "http://127.0.0.1:1",
          GITEA_ADMIN_TOKEN: "test-dummy-token",
          GITEA_ORG: "nm-platform"
        });
        try {
          const app = createApp({ ...services, config });
          const owner = async () => {
            const actor = await services.cliService.pairing.webOwner(binding.device, binding.fingerprint);
            return actor?.userId === a.userId && actor.tenantId === a.tenantId ? binding : undefined;
          };
          const parts = (["GET", "POST"] as const).map((method) =>
            authorRoute(method, (req) => app.fetch(req), config.session)
          );
          await withWorkbenchLink(parts, owner, async ({ site }) => {
            const ports = workbenchWorker(loopbackFetch(site))();
            const call = windowCall(ports.port1);
            try {
              expect((await call(WEB_ME)).status).toBe(401);
              expect(
                (
                  await call(WEB_LOGIN, "POST", {
                    email,
                    password,
                    ...(!target ? { setup_code: setup } : {})
                  })
                ).status
              ).toBe(200);
              if (!target) {
                const rule = await call(
                  project + "/rules",
                  "POST",
                  { chapter_number: 2, volume_id: volume, detailed_outline: "一次相遇" },
                  "rule.create:" + uuid()
                );
                const chapter = await call(
                  project + "/chapters",
                  "POST",
                  { chapter_number: 2, title: "清晨" },
                  "chapter.create:" + uuid()
                );
                expect([rule.status, chapter.status]).toEqual([201, 201]);
                target = { rule: resource.parse(rule.data).id, chapter: resource.parse(chapter.data).id };
              }
              const held = await services.chapterStreamLeaseService.acquire(a.tenantId, target.chapter);
              if (!held.acquired) throw Error("未获得隔离测试租约");
              try {
                const result = await call(
                  "/api/v1/chapters/" + target.chapter + "/generate",
                  "POST",
                  {
                    chapter_revision: 1,
                    rule_id: target.rule,
                    rule_revision: 1
                  },
                  "chapter.generate:" + uuid()
                );
                expect(result).toMatchObject(
                  stage === "production"
                    ? {
                        status: 503,
                        error_code: "system.dependency_unavailable",
                        params: { dependency: "quota" }
                      }
                    : { status: 423, error_code: "chapter.streaming_locked" }
                );
              } finally {
                await services.chapterStreamLeaseService.release(held.lease);
              }
              expect((await call(WEB_LOGOUT, "POST", {})).status).toBe(200);
              expect((await call(WEB_ME)).status).toBe(401);
            } finally {
              ports.port1.close();
              ports.port2.close();
            }
          });
        } finally {
          await services.close();
        }
      }
      const [counts] = await f.admin`SELECT
        (SELECT count(*)::int FROM llm_usage_events WHERE project_id=${a.project}) AS usage,
        (SELECT count(*)::int FROM llm_gateway_attempts WHERE project_id=${a.project}) AS attempts,
        (SELECT count(*)::int FROM chapter_versions WHERE project_id=${a.project}) AS versions`;
      expect(counts).toEqual({ usage: 0, attempts: 0, versions: 0 });
    } finally {
      await f.close();
    }
  },
  30000
);
