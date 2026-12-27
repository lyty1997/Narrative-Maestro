/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：在关模型的受管浏览器中手写、重登、清空和丢弃，逐层核实正文与保全记录。
 */

import assert from "node:assert/strict";
import type { Page } from "playwright-core";
import type postgres from "postgres";
import { z } from "zod";
import {
  ChapterCreateRequestSchema,
  ChapterResourceSchema,
  ChapterWorkbenchSchema,
  DraftPatchRequestSchema,
  MaterialEntrySchema,
  ProjectResourceSchema,
  SavedMaterialSchema
} from "@narrative-maestro/shared";
import { LocalDraftSchema } from "../../apps/web/src/features/editor/draft-record.ts";
import type { createGiteaClient } from "../../packages/core/src/adapters/gitea/client.ts";
import { button, capture, type chapterEnvironment } from "./chapter-fixture.ts";
import { readLocalCopy } from "./chapter-evidence.ts";
import { data, loginAuthor, submit } from "./m1-workspace.ts";

async function read(page: Page, path: string): Promise<unknown> {
  const response = await page.request.get(path, { maxRedirects: 0 });
  assert.equal(response.status(), 200, path);
  return z.object({ data: z.unknown() }).parse(await response.json()).data;
}

async function checkKept(page: Page, path: string, text: string): Promise<void> {
  const list = z.array(MaterialEntrySchema).parse(await read(page, path));
  for (const [action, revision, body] of [
    ["before_replace", 2, text],
    ["before_discard", 3, ""]
  ] as const) {
    const matches = list.filter((item) => item.operation === action);
    assert.equal(matches.length, 1, action);
    const [mark] = matches;
    assert.ok(mark?.revision === revision);
    const copy = SavedMaterialSchema.parse(await read(page, path + "/" + mark.id));
    assert.ok(
      "chapter_id" in copy.original && copy.original.has_unpublished_draft && copy.original.content === body,
      "保全的工作稿不完整"
    );
    assert.deepEqual(
      copy.source_ranges,
      body === "" ? [] : [{ source: "author", start: 0, end: Array.from(body).length }]
    );
  }
}

export async function verifyHandwriting(
  page: Page,
  env: ReturnType<typeof chapterEnvironment>,
  title: string,
  shots: string,
  sql: postgres.Sql,
  git: ReturnType<typeof createGiteaClient>
): Promise<{
  writes: string[];
  revisions: number[];
  versions: number;
  usage: number;
  reports: number;
  tasks: number;
  plans: number;
  files: number;
}> {
  const writes: string[] = [],
    errors: string[] = [],
    revisions: number[] = [];
  page.on("pageerror", (e) => errors.push(e.name));
  page.on("request", (req) => {
    const { origin, pathname } = new URL(req.url());
    if (!pathname.startsWith("/api/")) return;
    if (origin !== env.web) errors.push("非本机 API");
    if (req.method() !== "GET") writes.push(req.method() + " " + pathname);
  });
  page.on("response", (r) => {
    const p = new URL(r.url()).pathname;
    if (p.startsWith("/api/") && r.status() >= 400 && !(p === "/api/v1/auth/me" && r.status() === 401))
      errors.push(p + " HTTP " + String(r.status()));
  });
  console.log("停用模型，网页登录、新建作品，从没有安排和正文的第一章开始");
  await page.goto("/");
  const author = await loginAuthor(page, env);
  const create = page.getByRole("form", { name: "创建作品" });
  await create.getByLabel("书名").fill(title);
  await create.getByLabel("让 Director 建议下一步").uncheck();
  const project = ProjectResourceSchema.parse(
    await data(await submit(page, button(page, "创建作品"), "/api/v1/projects"))
  );
  assert.ok(project.git_repo_ready && !project.auto_advance && project.status === "INSPIRATION");
  const route = "/projects/" + project.id,
    base = "/api/v1" + route;
  await page.waitForURL(route + "/inspiration");
  await page.getByRole("link", { name: "章节创作" }).click();
  const form = page.getByRole("form", { name: "创建章节" });
  await form.getByLabel("章节号").fill("1");
  await form.getByLabel("章节标题").fill("灯与门");
  const created = await submit(page, button(page, "创建章节"), base + "/chapters");
  assert.equal(ChapterCreateRequestSchema.parse(created.request().postDataJSON()).rule_id ?? null, null);
  const chapter = ChapterResourceSchema.parse(await data(created));
  assert.ok(chapter.project_id === project.id && chapter.status === "BACKLOG");
  const url = route + "/chapters/" + chapter.id,
    api = "/api/v1/chapters/" + chapter.id;
  await page.waitForURL(url);
  const editor = page.getByRole("region", { name: "编辑工作稿" });
  const source = editor.getByRole("textbox", { name: "正文与格式标记" });
  const local = async () => {
    const raw = await readLocalCopy(page, chapter.id);
    if (!raw) return null;
    const record = LocalDraftSchema.parse(JSON.parse(raw));
    assert.ok(
      record.tenant_id === author.tenant.id &&
        record.user_id === author.user.id &&
        record.project_id === project.id &&
        !record.backup
    );
    return record.working;
  };
  // 分别读浏览器副本、工作台、数据库和正式文件。三处均无稿时才应显示新建入口。
  const check = async (text: string | null, revision: number) => {
    const state = ChapterWorkbenchSchema.parse(await read(page, api + "/workbench"));
    assert.ok(
      state.project_id === project.id && state.chapter_id === chapter.id && state.chapter_revision === 1
    );
    assert.ok(
      !state.git_ref && !state.current_version_id && !state.approval && !state.report && !state.review
    );
    assert.equal(state.pending_reason, "no_version");
    const draft = state.draft;
    assert.ok(
      draft.draft_content_temp === text &&
        draft.draft_revision === revision &&
        draft.has_unpublished_draft === (text !== null)
    );
    const copy = await local();
    if (text === null) assert.equal(copy, null);
    else {
      assert.ok(
        copy?.content === text && copy.sync_status === "synced_to_l2" && copy.draft_revision === revision
      );
      assert.ok(
        copy.draft_session_id === draft.draft_session_id &&
          copy.base_git_ref === null &&
          copy.chapter_revision === 1
      );
      assert.ok(draft.draft_base_chapter_revision === 1 && draft.draft_base_git_ref === null);
    }
    const [row] = await sql`select draft_content_temp,draft_revision,file_path,status,git_ref from chapters
      where tenant_id=${author.tenant.id} and project_id=${project.id} and id=${chapter.id}`;
    assert.ok(
      row?.["draft_content_temp"] === text &&
        row["draft_revision"] === revision &&
        row["status"] === "BACKLOG" &&
        row["git_ref"] === null
    );
    const file = z.string().min(1).parse(row["file_path"]);
    assert.ok((await git.getFile("repos/" + project.id, file, "main")) === null, "手写不产生正式文件");
    revisions.push(revision);
  };
  const rich = editor.getByRole("textbox", { name: "正文编辑区" });
  const useRich = page.viewportSize()?.width === 390;
  const sync = async (text: string, revision: number, automatic = false) => {
    const [saved] = await Promise.all([
      page.waitForResponse(
        (r) => new URL(r.url()).pathname === api + "/draft" && r.request().method() === "PATCH"
      ),
      (async () => {
        if (useRich && !automatic) {
          await rich.click();
          await page.keyboard.insertText(text);
        } else await source.fill(text);
        if (!automatic) await button(page, "保存工作稿").click();
      })()
    ]);
    assert.equal(saved.status(), 200);
    const request = DraftPatchRequestSchema.parse(saved.request().postDataJSON());
    assert.ok(
      !request.adopt_current_base &&
        request.draft_content_temp === text &&
        request.draft_revision === revision - 1
    );
    await editor.getByText(/草稿已保存到作品/u).waitFor();
    await check(text, revision);
  };
  await page.getByText(/可以先自己写/u).waitFor();
  await button(page, "开始写作").click();
  await rich.waitFor();
  if (!useRich) {
    await button(page, "显示格式标记").click();
    assert.equal(await source.inputValue(), "");
  }
  await check(null, 1);
  assert.equal(writes.length, 3);
  const text = useRich ? "夜色正浓，门🔑后有光。𠮷" : "夜色正浓，门🔑后有光。  \n灯影落在一封旧信上。𠮷\n";
  await sync(text, 2);
  await editor.getByText(/可以直接写正文/u).waitFor();
  assert.equal(await editor.getByRole("alert").count(), 0);
  assert.equal(await button(page, "保存版本").count(), 0);
  await capture(shots, "written", editor);
  await button(page, "退出编辑").click();
  await button(page, "保留草稿稍后再编").waitFor();
  assert.equal(await button(page, "保存为版本").count(), 0);
  await button(page, "保留草稿稍后再编").click();
  await button(page, "继续编辑").waitFor();
  console.log("退出登录、重登、确认本机副本，逐字恢复后删成空稿");
  await submit(page, button(page, "退出登录"), "/api/auth/logout");
  const back = await loginAuthor(page, env);
  assert.ok(back.user.id === author.user.id && back.tenant.id === author.tenant.id);
  await page.getByRole("form", { name: "创建作品" }).waitFor();
  await page.goto(url);
  await button(page, "继续编辑").click();
  await button(page, "允许检查本机副本").click();
  await button(page, "显示格式标记").click();
  assert.ok((await source.inputValue()) === text, "重登恢复的原文错误");
  await check(text, 2);
  await sync("", 3, true);
  await capture(shots, "empty", editor);
  await button(page, "丢弃").click();
  await button(page, "确认丢弃").waitFor();
  assert.equal(writes.length, 7);
  await button(page, "确认丢弃").click();
  await page.getByText(/已丢弃草稿/u).waitFor();
  await page.reload();
  await button(page, "开始写作").waitFor();
  await check(null, 4);
  await checkKept(page, base + "/materials/manuscript/" + chapter.id + "/versions", text);
  const [row] = await sql<
    { versions: number; reports: number; tasks: number; usage: number; plans: number }[]
  >`select
   (select count(*)::int from chapter_versions where chapter_id=${chapter.id}) versions,
   (select count(*)::int from llm_usage_events where project_id=${project.id}) usage,
   (select count(*)::int from review_reports where project_id=${project.id}) reports,
   (select count(*)::int from event_store where project_id=${project.id} and actor_type in ('writer','director','reviewer')) tasks,
   (select count(*)::int from rules where project_id=${project.id}) plans`;
  assert.ok(row && Object.values(row).every((n) => n === 0), "手写触发了额外写入");
  assert.deepEqual(errors, []);
  assert.deepEqual(writes, [
    "POST /api/auth/dev-login",
    "POST /api/v1/projects",
    "POST " + base + "/chapters",
    "PATCH " + api + "/draft",
    "POST /api/auth/logout",
    "POST /api/auth/dev-login",
    "PATCH " + api + "/draft",
    "POST " + api + "/draft/discard"
  ]);
  return { writes: writes.map((method) => method.split("/").at(-1) ?? ""), revisions, ...row, files: 0 };
}
