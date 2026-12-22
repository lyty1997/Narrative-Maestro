/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：以作者身份从网页登录走到首章，核对阶段推进、创作材料和最终用量。
 */
import assert from "node:assert/strict";
import type { Locator, Page, Response } from "playwright-core";
import type postgres from "postgres";
import { z } from "zod";
import {
  AuthMeResponseSchema,
  ChapterCreateRequestSchema,
  ChapterResourceSchema,
  DirectorMessageCreateResponseSchema,
  OutlineNodeResourceSchema,
  ProjectResourceSchema,
  RuleResourceSchema,
  StageAdvanceRequestSchema,
  type OutlineNodeResource,
  type RuleResource
} from "@narrative-maestro/shared";
import {
  button,
  capture,
  chapterFixture,
  type chapterEnvironment,
  type ChapterFixture
} from "./chapter-fixture.ts";

interface Workspace {
  fixture: ChapterFixture;
  verify: () => Promise<{ stage: string; advances: number; usage: number; settings: number }>;
}

// 先订阅再点击，所有写入都由页面触发。只输出失败层和状态，不能打印登录请求或响应正文。
export async function submit(page: Page, target: Locator, path: string, method = "POST"): Promise<Response> {
  const [response] = await Promise.all([
    page.waitForResponse((r) => r.request().method() === method && new URL(r.url()).pathname === path),
    target.click()
  ]);
  assert.ok(response.ok(), `API ${method} ${path} 返回 ${response.status()}`);
  return response;
}

export async function data(response: Response): Promise<unknown> {
  return z.object({ data: z.unknown() }).parse(await response.json()).data;
}

export async function loginAuthor(
  page: Page,
  env: ReturnType<typeof chapterEnvironment>
): Promise<ReturnType<typeof AuthMeResponseSchema.parse>> {
  await page.getByLabel("邮箱").fill(env.credentials.email);
  await page
    .getByLabel("密码")
    .fill(env.credentials.password)
    .catch(() => {
      throw new Error("UI 登录密码输入失败");
    });
  const [me] = await Promise.all([
    page.waitForResponse((r) => r.ok() && new URL(r.url()).pathname === "/api/v1/auth/me"),
    submit(page, button(page, "登录"), "/api/auth/dev-login")
  ]);
  const author = AuthMeResponseSchema.parse(await data(me));
  assert.ok(author.user.email === env.credentials.email);
  return author;
}

async function checkNavigation(page: Page): Promise<void> {
  const nav = page.getByRole("navigation", { name: "创作模块" });
  await nav.waitFor();
  assert.deepEqual(
    await nav.getByRole("link").evaluateAll((links) => links.map((a) => a.getAttribute("aria-label"))),
    ["灵感构思", "大纲规划", "章节安排", "章节创作"]
  );
  assert.equal(await page.locator('a[href*="/settings"]').count(), 0);
}

export async function createInWorkspace(
  page: Page,
  env: ReturnType<typeof chapterEnvironment>,
  title: string,
  shots: string,
  sql: postgres.Sql
): Promise<Workspace> {
  const writes: string[] = [];
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.name));
  page.on("request", (request) => {
    const { origin, pathname } = new URL(request.url());
    if (!pathname.startsWith("/api/")) return;
    if (origin !== env.web) errors.push("跨源 API 请求");
    if (request.method() !== "GET") writes.push(request.method() + " " + pathname);
  });
  page.on("response", (r) => {
    const path = new URL(r.url()).pathname;
    if (!path.startsWith("/api/")) return;
    if (r.status() >= 400 && !(r.status() === 401 && path === "/api/v1/auth/me" && !writes.length)) {
      const failure = `API ${path} HTTP ${r.status()}`;
      errors.push(failure);
      console.error(failure);
    }
  });

  console.log("网页登录和新建作品");
  await page.goto("/");
  const author = await loginAuthor(page, env);
  const create = page.getByRole("form", { name: "创建作品" });
  await create.getByLabel("书名").fill(title);
  await create.getByLabel("让 Director 建议下一步").check();
  const project = ProjectResourceSchema.parse(
    await data(await submit(page, button(page, "创建作品"), "/api/v1/projects"))
  );
  assert.ok(project.git_repo_ready && project.auto_advance && project.title === title);
  assert.equal(project.status, "INSPIRATION");
  const base = "/api/v1/projects/" + project.id;
  const route = "/projects/" + project.id;
  const currentStage = async (): Promise<string> => {
    const [row] = await sql<
      { status: string }[]
    >`SELECT status FROM projects WHERE id=${project.id} AND tenant_id=${author.tenant.id}`;
    assert.ok(row, "新项目必须属于本次登录的默认租户");
    return row.status;
  };

  console.log("Director 对话和作者显式推进");
  await page.waitForURL(route + "/inspiration");
  await checkNavigation(page);
  const advance = button(page, "进入大纲阶段");
  await advance.waitFor();
  assert.ok(await advance.isDisabled(), "尚未对话时不允许推进");
  const idea = "一名记者收到一封没有署名的信，信上预告了明天的一场失踪。";
  await page.getByLabel("你的想法").fill(idea);
  const pair = DirectorMessageCreateResponseSchema.parse(
    await data(await submit(page, button(page, "发送消息"), base + "/director/messages"))
  );
  assert.equal(pair.user_message.content, idea);
  assert.equal(pair.assistant_message.reply_to_message_id, pair.user_message.id);
  await page.getByText(pair.assistant_message.content, { exact: true }).waitFor();
  assert.equal(await currentStage(), "INSPIRATION", "启用建议也不能代替作者推进");
  assert.ok(!writes.includes("POST " + base + "/stages/advance"));
  await capture(shots, "director", page.getByRole("region", { name: "把灵感聊成故事" }));
  const change = await submit(page, advance, base + "/stages/advance");
  const decision = StageAdvanceRequestSchema.parse(change.request().postDataJSON());
  const advanced = ProjectResourceSchema.parse(await data(change));
  assert.equal(advanced.id, project.id);
  assert.equal(advanced.status, "OUTLINE");
  await page.waitForURL(route + "/outline");
  const node = await editOutline(page, base, shots);
  assert.equal(node.project_id, project.id);
  await page.getByRole("link", { name: "章节安排" }).click();
  await page.waitForURL(route + "/rules");
  const rule = await editRule(page, base, shots, node.body);
  assert.equal(rule.project_id, project.id);

  console.log("选取最新规则并进入新建章节");
  await page.getByRole("link", { name: "章节创作" }).click();
  await page.waitForURL(route + "/chapters");
  const form = page.getByRole("form", { name: "创建章节" });
  await form.getByLabel("章节号").fill("1");
  await form.getByLabel("章节标题").fill("雨夜来信");
  await form.getByText(rule.detailed_outline, { exact: true }).waitFor();
  await form.getByLabel("使用这份安排").check();
  const created = await submit(page, button(page, "创建章节"), base + "/chapters");
  const selected = ChapterCreateRequestSchema.parse(created.request().postDataJSON());
  assert.equal(selected.rule_id, rule.id);
  assert.equal(selected.volume_id, rule.volume_id);
  const chapter = ChapterResourceSchema.parse(await data(created));
  assert.equal(chapter.project_id, project.id);
  assert.equal(chapter.chapter_number, 1);
  await page.waitForURL(route + "/chapters/" + chapter.id);
  await checkNavigation(page);
  assert.equal(await currentStage(), "OUTLINE");
  const fixture = chapterFixture(page.request, chapter, rule);
  return {
    fixture,
    async verify() {
      console.log("核对项目、阶段事件、三次模拟调用和设置页边界");
      await checkNavigation(page);
      const stage = await currentStage();
      assert.equal(stage, "OUTLINE");
      const advances = await sql<
        { payload: unknown; trace_id: string; actor_id: string }[]
      >`SELECT payload, trace_id, actor_id FROM event_store
        WHERE project_id=${project.id} AND kind='project.stage_advanced'`;
      assert.equal(advances.length, 1);
      const [event] = advances;
      assert.ok(event);
      assert.deepEqual(event.payload, decision, "阶段事件须绑定作者本次确认");
      assert.equal(event.trace_id, change.request().headers()["x-trace-id"]);
      assert.equal(event.actor_id, author.user.id);
      const usage = await sql<
        { task_id: string; task_kind: string; provider: string; status: string }[]
      >`SELECT task_id,task_kind,provider,status FROM llm_usage_events
        WHERE project_id=${project.id} ORDER BY task_kind`;
      assert.deepEqual(
        usage.map((u) => u.task_kind),
        ["chapter_review", "director_inspiration", "writer_chapter_draft"]
      );
      assert.ok(usage.every((u) => u.provider === "mock_writer" && u.status === "succeeded"));
      assert.equal(usage[1]?.task_id, pair.task_id);
      const [source] = await sql`SELECT body FROM outlines WHERE id=${node.id} AND project_id=${project.id}`;
      assert.ok(source?.["body"] === node.body);
      const settings = await page.goto(route + "/settings");
      assert.ok(settings?.status() === 404, "设置直达必须返回 HTTP 404");
      assert.equal(settings.request().redirectedFrom(), null, "设置直达不能重定向至其它 404 页面");
      assert.equal(settings.url(), env.web + route + "/settings");
      assert.deepEqual(errors, []);
      assert.deepEqual(writes, [
        "POST /api/auth/dev-login",
        "POST /api/v1/projects",
        "POST " + base + "/director/messages",
        "POST " + base + "/stages/advance",
        "POST " + base + "/outlines",
        "PATCH /api/v1/outlines/" + node.id,
        "POST " + base + "/rules",
        "PATCH /api/v1/rules/" + rule.id,
        "POST " + base + "/chapters",
        "POST " + fixture.url + "/generate",
        "POST " + fixture.url + "/review-decisions"
      ]);
      return { stage, advances: advances.length, usage: usage.length, settings: settings.status() };
    }
  };
}

// PATCH 回执先于权威清单刷新。识别新编辑期后再取证，避免对着已卸载的旧表单截图。
async function verifySavedForm(form: Locator, label: string, expected: string): Promise<void> {
  const area = form.getByLabel(label).and(form.locator("textarea:enabled"));
  await area.waitFor();
  assert.equal(await area.inputValue(), expected);
  for (const name of ["撤销", "重做"])
    assert.ok(await form.getByRole("button", { name, exact: true }).isDisabled());
}

async function editOutline(page: Page, base: string, shots: string): Promise<OutlineNodeResource> {
  console.log("创建并修改大纲节点");
  await button(page, "写第一段大纲").click();
  const outline = page.getByRole("form", { name: "创建大纲段落" });
  await outline.getByLabel("标题").fill("第一幕 · 雨夜来信");
  await outline.getByLabel("正文").fill("记者收到匿名信。");
  await outline.getByText("更多设置（可选）").click();
  assert.doesNotMatch(await outline.innerText(), /JSON|Metadata|node_type|节点|父节点|数字排序/u);
  assert.equal(await outline.getByLabel("段落类型").inputValue(), "act");
  const node = OutlineNodeResourceSchema.parse(
    await data(await submit(page, button(page, "添加段落"), base + "/outlines"))
  );
  await page.getByRole("region", { name: "当前段落" }).getByRole("heading", { name: node.title }).waitFor();
  await page.getByRole("region", { name: "新建大纲段落" }).getByRole("button", { name: "收起" }).click();
  const form = page.getByRole("form", { name: "编辑大纲段落" });
  const body = "记者核对信上的地址，发现那里早已废弃。";
  await form.getByLabel("正文").fill(body);
  const save = form.getByRole("button", { name: "保存", exact: true });
  const changed = OutlineNodeResourceSchema.parse(
    await data(await submit(page, save, "/api/v1/outlines/" + node.id, "PATCH"))
  );
  assert.ok(changed.id === node.id && changed.revision === node.revision + 1 && changed.body === body);
  await verifySavedForm(form, "正文", body);
  await capture(shots, "outline", form);
  return changed;
}

async function editRule(page: Page, base: string, shots: string, body: string): Promise<RuleResource> {
  console.log("创建并更新第一章安排");
  await button(page, "创建安排").click();
  const rules = page.getByRole("form", { name: "创建章节安排" });
  await rules.getByLabel("章节号").fill("1");
  await rules.getByLabel("本章细纲").fill(body);
  await rules.getByText("更多设置（可选）").click();
  const note = "只写记者看见的事。";
  await rules.getByLabel("想怎么讲？").fill(note);
  assert.doesNotMatch(await rules.innerText(), /JSON|author_intents|卷 ID|Rule|钩子设计/u);
  const initial = RuleResourceSchema.parse(
    await data(await submit(page, rules.getByRole("button", { name: "创建安排" }), base + "/rules"))
  );
  await button(page, "第 1 章").waitFor();
  await page.getByRole("region", { name: "新建章节安排" }).getByRole("button", { name: "收起" }).click();
  await button(page, "第 1 章").click();
  const form = page.getByRole("form", { name: "编辑章节安排" });
  const plan = body + "门缝里又塞进了一封信。";
  await form.getByLabel("本章细纲").fill(plan);
  await form.getByText("更多设置（可选）").click();
  assert.equal(await form.getByLabel("想怎么讲？").inputValue(), note);
  const ending = "先不揭晓寄信人。";
  await form.getByLabel("结尾想留下什么？").fill(ending);
  const save = form.getByRole("button", { name: "保存", exact: true });
  const rule = RuleResourceSchema.parse(
    await data(await submit(page, save, "/api/v1/rules/" + initial.id, "PATCH"))
  );
  assert.ok(
    rule.id === initial.id && rule.revision === initial.revision + 1 && rule.detailed_outline === plan
  );
  assert.deepEqual(rule.writing_constraints, { author_note: note });
  assert.deepEqual(rule.hook_design, { ending });
  await verifySavedForm(form, "本章细纲", plan);
  if (!(await form.getByLabel("结尾想留下什么？").isVisible()))
    await form.getByText("更多设置（可选）").click();
  assert.equal(await form.getByLabel("结尾想留下什么？").inputValue(), ending);
  await capture(shots, "rule", form);
  return rule;
}
