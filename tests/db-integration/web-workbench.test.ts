/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：由生产装配、真实工作台登录、PG 与 Valkey 对照原站和跨机编辑及争锁结果。
 */
import crypto from "node:crypto";
import { it, expect } from "vitest";
import { z } from "zod";
import { createUuidV7 as uuid, WEB_LOGIN, WEB_LOGOUT, WEB_ME } from "@narrative-maestro/shared";
import { createApp } from "../../apps/api/src/app.ts";
import { buildContainer } from "../../apps/api/src/container.ts";
import { loadAppConfig } from "../../apps/api/src/config/env.ts";
import { authorRoute } from "../../apps/api/src/cli/web-adapter.ts";
import { loopbackFetch, withWorkbenchLink } from "../helpers/workbench-link.ts";
import { workbenchWorker } from "../helpers/workbench-worker.ts";
import { openCliFixture } from "./cli-fixture.ts";
import { webDevice } from "./web-device-fixture.ts";
import { apiPhase } from "../../scripts/cross-machine/workbench-stages.ts";

const apiReply = z.object({
  data: z.unknown().optional(),
  error_code: z.string().optional(),
  params: z.object({ dependency: z.string().optional() }).optional()
});
const resource = z.object({ id: z.uuid() });
function windowCall(port: MessagePort) {
  return async (path: string, method = "GET", input?: object, key?: string) => {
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
          { path, method, headers: key ? { "idempotency-key": key } : {}, body: JSON.stringify(input) },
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
            expect((await call(root + "/workbench?include_draft_eligibility=true")).status).toBe(401);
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
