/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：在本轮专属环境准备章节前置，记录真实工作台的请求与视口证据。
 */

import assert from "node:assert/strict";
import { join } from "node:path";
import type { APIRequestContext, APIResponse, BrowserContext, Locator, Page, Request } from "playwright-core";
import { z } from "zod";
import {
  ChapterResourceSchema,
  createUuidV7,
  DirectorMessageCreateResponseSchema,
  DraftResourceSchema,
  ProjectResourceSchema,
  RuleResourceSchema,
  type ChapterResource,
  type OperationType,
  type RuleResource
} from "@narrative-maestro/shared";
import { parseIdempotencyKey } from "../../apps/web/src/api/idempotency.ts";
import { loadGiteaConfigFromEnv } from "../../packages/core/src/adapters/gitea/env.ts";
import { parseTestDatabaseUrl } from "../lib/test-database-target.ts";

const environment = z.object({
  NM_TEST_APP_ROLE: z.string().regex(/^nm_test_app_[0-9a-f]{24}$/u),
  NM_RUNTIME_WEB_URL: z.string().regex(/^http:\/\/127\.0\.0\.1:\d+$/u),
  SYSTEM_DATABASE_URL: z.string().min(1),
  CHAPTERS_E2E_CHROME: z.string().min(1).optional(),
  DEV_AUTH_EMAIL: z.email(),
  DEV_AUTH_PASSWORD: z.uuid()
});

export function chapterEnvironment(source: NodeJS.ProcessEnv): {
  web: string;
  database: string;
  marker: string;
  git: ReturnType<typeof loadGiteaConfigFromEnv>;
  credentials: { email: string; password: string };
  chrome: string | undefined;
} {
  const env = environment.parse(source);
  const id = env.NM_TEST_APP_ROLE.slice("nm_test_app_".length);
  const database = parseTestDatabaseUrl(env.SYSTEM_DATABASE_URL, "章节验收");
  assert.equal(database.pathname, "/nm_test_" + id);
  assert.equal(database.username, "nm_test_sys_" + id);
  const git = loadGiteaConfigFromEnv(source);
  assert.equal(git.org, "nmtest" + id);
  assert.ok(["127.0.0.1", "localhost", "[::1]"].includes(new URL(git.baseUrl).hostname));
  assert.equal(env.DEV_AUTH_EMAIL, "chapters-" + id + "@example.test");
  return {
    web: env.NM_RUNTIME_WEB_URL,
    database: database.href,
    marker: "narrative-maestro-test:" + id,
    git,
    credentials: { email: env.DEV_AUTH_EMAIL, password: env.DEV_AUTH_PASSWORD },
    chrome: env.CHAPTERS_E2E_CHROME
  };
}

async function data(pending: Promise<APIResponse>): Promise<unknown> {
  const response = await pending;
  assert.ok(response.ok(), new URL(response.url()).pathname + " HTTP " + String(response.status()));
  return z.object({ data: z.unknown() }).parse(await response.json()).data;
}

export interface ChapterFixture {
  chapter: ChapterResource;
  rule: RuleResource;
  url: string;
  read: () => Promise<ChapterResource>;
  draft: () => Promise<z.infer<typeof DraftResourceSchema>>;
}

export function chapterFixture(
  request: APIRequestContext,
  chapter: ChapterResource,
  rule: RuleResource
): ChapterFixture {
  assert.equal(chapter.status, "BACKLOG");
  assert.equal(chapter.project_id, rule.project_id);
  assert.equal(chapter.chapter_number, rule.chapter_number);
  assert.equal(chapter.volume_id, rule.volume_id);
  const url = "/api/v1/chapters/" + chapter.id;
  return {
    chapter,
    rule,
    url,
    read: async () => ChapterResourceSchema.parse(await data(request.get(url + "?include_content=true"))),
    draft: async () => DraftResourceSchema.parse(await data(request.get(url + "/draft")))
  };
}

// 单章专项仅通过 API 建立前置。M1 冒烟从登录起全部经过浏览器控件。
export async function prepareChapter(
  request: APIRequestContext,
  env: ReturnType<typeof chapterEnvironment>,
  title: string
): Promise<ChapterFixture> {
  await data(request.post("/api/auth/dev-login", { data: env.credentials, maxRedirects: 0 }));
  return prepareChapterInSession(request, title);
}

export async function prepareChapterInSession(
  request: APIRequestContext,
  title: string
): Promise<ChapterFixture> {
  const { csrf_token: csrf } = z
    .object({ csrf_token: z.string().min(1) })
    .parse(await data(request.get("/api/auth/csrf")));
  const post = (path: string, operation: OperationType, body: object) =>
    data(
      request.post("/api/v1/" + path, {
        headers: { "X-CSRF-Token": csrf, "Idempotency-Key": operation + ":" + createUuidV7() },
        data: body
      })
    );
  const project = ProjectResourceSchema.parse(
    await post("projects", "project.create", {
      title,
      template_id: "xuanhuan",
      guidance_level: "balanced",
      auto_advance: true
    })
  );
  const base = "projects/" + project.id + "/";
  const turn = DirectorMessageCreateResponseSchema.parse(
    await post(base + "director/messages", "director.message.create", {
      client_message_id: createUuidV7(),
      content: "雨夜入城的旅者带着一封无名信，准备寻找守桥人。",
      response_mode: "sync"
    })
  );
  assert.equal(turn.assistant_message.reply_to_message_id, turn.user_message.id);
  z.object({ status: z.literal("OUTLINE") }).parse(
    await post(base + "stages/advance", "project.stage.advance", {
      from_status: "INSPIRATION",
      to_status: "OUTLINE",
      user_decision_id: createUuidV7()
    })
  );
  const chapter = ChapterResourceSchema.parse(
    await post(base + "chapters", "chapter.create", { chapter_number: 1, title: "秋雨入城" })
  );
  assert.equal(chapter.project_id, project.id);
  const rule = RuleResourceSchema.parse(
    await post(base + "rules", "rule.create", {
      chapter_number: 1,
      detailed_outline: "主人公在城门外确认线索，并进入城中推进调查。",
      writing_constraints: { perspective: "third_person" },
      hook_design: { ending: "新的钟声响起" }
    })
  );
  return chapterFixture(request, chapter, rule);
}

export function observe(
  context: BrowserContext,
  chapterUrl: string
): {
  writes: Request[];
  reads: Request[];
  expectRead: (page: Page, start: number, what: "metadata" | "content" | "draft") => void;
  check: (expected: readonly string[], history?: { base: string; head: string }) => void;
} {
  const writes: Request[] = [],
    reads: Request[] = [],
    errors: string[] = [];
  context.on("weberror", (error) => errors.push(error.error().name));
  context.on("response", (response) => {
    const path = new URL(response.url()).pathname;
    if (path.startsWith("/api/") && response.status() >= 400)
      errors.push(path + " HTTP " + String(response.status()));
  });
  context.on("request", (request) => {
    const path = new URL(request.url()).pathname;
    if (!path.startsWith("/api/v1/")) return;
    if (request.method() === "GET") reads.push(request);
    else writes.push(request);
  });
  return {
    writes,
    reads,
    expectRead(page, start, what) {
      const match = reads.slice(start).some((request) => {
        const { pathname, searchParams } = new URL(request.url());
        if (request.frame().page() !== page) return false;
        if (what === "draft") return pathname === chapterUrl + "/draft";
        return pathname === chapterUrl && searchParams.get("include_content") === String(what === "content");
      });
      assert.ok(match, "当前页面未发起需要的章节读取 " + what);
    },
    check(expected, history) {
      assert.deepEqual(errors, []);
      // 比对完整顺序，额外的 generate、人工 review 或另一个标签发出的写入也会失败。
      assert.deepEqual(
        writes.map((req) => req.method() + " " + new URL(req.url()).pathname),
        expected.map((action) => (action === "draft" ? "PATCH " : "POST ") + chapterUrl + "/" + action)
      );
      const keys = new Set<string>();
      for (const [index, request] of writes.entries()) {
        const key = request.headers()["idempotency-key"];
        const action = expected[index];
        assert.ok(action);
        if (action === "draft") {
          assert.equal(key, undefined);
          continue;
        }
        const operation =
          action === "review-decisions" ? "chapter.review.decision.create" : "chapter." + action;
        const checked = parseIdempotencyKey(key);
        assert.ok(checked.startsWith(operation + ":") && !keys.has(checked), "首发幂等键作用域错误或重复");
        keys.add(checked);
      }
      const comparisons = reads
        .map((req) => new URL(req.url()))
        .filter(({ pathname }) => pathname === chapterUrl + "/diff");
      assert.deepEqual(
        comparisons.map(({ searchParams }) => ({
          base: searchParams.get("base"),
          head: searchParams.get("head")
        })),
        history ? [history] : [],
        "仅在主动对比历史版本时按选定方向请求一次差异，工作稿比较必须在本地完成"
      );
    }
  };
}

export function button(page: Page, name: string): Locator {
  return page.getByRole("button", { name, exact: true });
}

export async function capture(directory: string, name: string, region: Locator): Promise<void> {
  await region.scrollIntoViewIfNeeded();
  const { width, overflow, outside } = await region.evaluate((el) => {
    const box = el.getBoundingClientRect();
    return {
      width: innerWidth,
      overflow: Math.max(document.documentElement.scrollWidth - innerWidth, el.scrollWidth - el.clientWidth),
      outside: box.left < -1 || box.right > innerWidth + 1
    };
  });
  assert.ok(overflow <= 1 && !outside, name + " 横向越界");
  await region.screenshot({
    path: join(directory, String(width) + "-" + name + ".png"),
    animations: "disabled"
  });
}
