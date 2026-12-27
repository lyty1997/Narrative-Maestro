/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：在同一作者的真实浏览器中逐步核验三种编辑、空稿、跨章隔离与迟到保存。
 */

import assert from "node:assert/strict";
import type { Locator, Page } from "playwright-core";
import type postgres from "postgres";
import { z } from "zod";
import {
  createUuidV7,
  ChapterResourceSchema,
  ChapterWorkbenchSchema,
  DraftPatchRequestSchema,
  OutlineNodeResourceSchema,
  ProjectResourceSchema,
  RuleResourceSchema
} from "@narrative-maestro/shared";
import { button, capture } from "./chapter-fixture.ts";
import { data, submit } from "./m1-workspace.ts";

const control = (parent: Locator, name: string) => parent.getByRole("button", { name, exact: true });
const line = "门🔑后，雨停了。";
const changed = line + "  \n𠮷在树下拾到一封信。\n";
const text = (area: Locator) => area.inputValue();
const form = (page: Page, name: string) => page.getByRole("form", { name, exact: true });

async function csrf(page: Page) {
  const { data } = z
    .object({ data: z.object({ csrf_token: z.string() }) })
    .parse(await (await page.request.get("/api/auth/csrf")).json());
  return { "X-CSRF-Token": data.csrf_token };
}

// 两次删除的可见结果相同。核对浏览器实际选区和服务端保存的原始换行。
async function deleteFirstLine(page: Page, panel: Locator, area: Locator, endpoint: string) {
  assert.equal(await text(area), "甲\n甲\n乙");
  await area.focus();
  await area.evaluate((field: HTMLTextAreaElement) => {
    field.setSelectionRange(0, 2);
  });
  await area.press("Backspace");
  assert.equal(await text(area), "甲\n乙");
  return data(await submit(page, control(panel, "保存"), endpoint, "PATCH"));
}

// 用浏览器真实组合事件提交一个汉字，撤销不能留下中途的拉丁字母。
async function compose(page: Page, area: Locator) {
  const cdp = await page.context().newCDPSession(page);
  try {
    await area.focus();
    for (const entry of ["y", "yu"]) {
      await cdp.send("Input.imeSetComposition", {
        text: entry,
        selectionStart: entry.length,
        selectionEnd: entry.length
      });
      assert.equal(await text(area), entry);
    }
    await cdp.send("Input.insertText", { text: "雨" });
    assert.equal(await text(area), "雨");
    await area.press("Control+z");
    assert.equal(await text(area), "");
    await area.press("Control+y");
    assert.equal(await text(area), "雨");
    await area.press("Control+z");
    assert.equal(await text(area), "");
  } finally {
    await cdp.detach();
  }
}

async function steps(parent: Locator, area: Locator, initial: string, keep: boolean) {
  const undo = control(parent, "撤销"),
    redo = control(parent, "重做");
  await area.waitFor();
  assert.equal(await text(area), initial);
  const first = initial + "城外下雨了。";
  await area.fill(first);
  await area.fill(changed);
  await area.fill("");
  await undo.click();
  assert.equal(await text(area), changed);
  await area.press("Control+z");
  assert.equal(await text(area), first);
  await undo.click();
  assert.equal(await text(area), initial);
  await area.press("Control+Shift+z");
  assert.equal(await text(area), first);
  await area.press("Control+y");
  assert.equal(await text(area), changed);
  await redo.click();
  assert.equal(await text(area), "");
  assert.ok(await redo.isDisabled());
  if (keep) await undo.click();
  assert.equal(await text(area), keep ? changed : "");
}

async function newBook(page: Page, title: string) {
  await page.goto("/");
  const create = form(page, "创建作品");
  await create.getByLabel("书名").fill(title);
  await create.getByLabel("让 Director 建议下一步").uncheck();
  const book = ProjectResourceSchema.parse(
    await data(await submit(page, button(page, "创建作品"), "/api/v1/projects"))
  );
  const route = "/projects/" + book.id;
  await page.waitForURL(route + "/inspiration");
  return route;
}

async function outline(page: Page, route: string, shots: string) {
  console.log("大纲的新建、修改、空稿与另窗先写");
  const path = route + "/outline",
    title = "车站的访客";
  await page.goto(path);
  await button(page, "写第一段大纲").click();
  const create = form(page, "创建大纲段落");
  await create.getByLabel("标题").fill(title);
  await compose(page, create.getByLabel("正文"));
  await steps(create, create.getByLabel("正文"), "", true);
  const node = OutlineNodeResourceSchema.parse(
    await data(await submit(page, button(page, "添加段落"), "/api/v1" + route + "/outlines"))
  );
  assert.equal(node.body, changed);
  const endpoint = "/api/v1/outlines/" + node.id;
  const panel = form(page, "编辑大纲段落"),
    area = panel.getByLabel("正文");
  await page.getByRole("region", { name: "新建大纲段落" }).getByRole("button", { name: "收起" }).click();
  await steps(panel, area, changed, false);
  await capture(shots, "undo-outline", panel);
  const saved = OutlineNodeResourceSchema.parse(
    await data(await submit(page, control(panel, "保存"), endpoint, "PATCH"))
  );
  assert.ok(saved.id === node.id && saved.revision === node.revision + 1 && saved.body === "");
  async function reopen(tab: Page) {
    await tab.goto(path);
    await button(tab, title).click();
    const target = form(tab, "编辑大纲段落");
    await target.getByLabel("正文").waitFor();
    assert.ok(await control(target, "撤销").isDisabled());
    return target;
  }
  await reopen(page);
  assert.equal(await text(area), "");
  const other = await page.context().newPage();
  try {
    const second = await reopen(other);
    await area.fill("本地旧结尾");
    await area.fill("作者暂存");
    const fresh = "另一窗口写的新结尾。";
    await second.getByLabel("正文").fill(fresh);
    const latest = OutlineNodeResourceSchema.parse(
      await data(await submit(other, control(second, "保存"), endpoint, "PATCH"))
    );
    assert.equal(latest.body, fresh);
    await control(panel, "撤销").click();
    assert.equal(await text(area), "本地旧结尾");
    const [conflict] = await Promise.all([
      page.waitForResponse((r) => new URL(r.url()).pathname === endpoint && r.request().method() === "PATCH"),
      control(panel, "保存").click()
    ]);
    assert.equal(conflict.status(), 409);
    await page.getByRole("dialog").waitFor();
    assert.ok(await control(panel, "撤销").isDisabled());
    assert.equal(await text(area), "本地旧结尾");
    const latestPanel = await reopen(other);
    assert.equal(await text(latestPanel.getByLabel("正文")), fresh);
    await button(page, "打开最新版本").click();
    await panel.locator("textarea[name=body]:enabled").waitFor();
    assert.equal(await text(area), fresh);
    assert.ok(await control(panel, "撤销").isDisabled());
    const mixed = await page.request.patch(endpoint, {
      headers: await csrf(page),
      data: { revision: latest.revision, body: "甲\r\n甲\n乙" }
    });
    assert.equal(mixed.status(), 200);
    await reopen(page);
    const edited = OutlineNodeResourceSchema.parse(await deleteFirstLine(page, panel, area, endpoint));
    assert.equal(edited.body, "甲\n乙");
  } finally {
    await other.close();
  }
}

async function plan(page: Page, route: string, shots: string) {
  console.log("本章安排按次撤销并重开已保存的空稿");
  await page.goto(route + "/rules");
  await button(page, "创建安排").click();
  const create = form(page, "创建章节安排");
  await create.getByLabel("章节号").fill("1");
  await steps(create, create.getByLabel("本章细纲"), "", true);
  const rule = RuleResourceSchema.parse(
    await data(await submit(page, control(create, "创建安排"), "/api/v1" + route + "/rules"))
  );
  assert.equal(rule.detailed_outline, changed);
  await button(page, "第 1 章").waitFor();
  await page.getByRole("region", { name: "新建章节安排" }).getByRole("button", { name: "收起" }).click();
  await button(page, "第 1 章").click();
  const panel = form(page, "编辑章节安排"),
    area = panel.getByLabel("本章细纲");
  await steps(panel, area, changed, false);
  await capture(shots, "undo-plan", panel);
  const saved = RuleResourceSchema.parse(
    await data(await submit(page, control(panel, "保存"), "/api/v1/rules/" + rule.id, "PATCH"))
  );
  assert.ok(saved.id === rule.id && saved.revision === rule.revision + 1 && saved.detailed_outline === "");
  await page.reload();
  await button(page, "第 1 章").click();
  assert.equal(await text(area), "");
  assert.ok(await control(panel, "撤销").isDisabled());
  const headers = await csrf(page);
  const endpoint = "/api/v1/rules/" + rule.id;
  const mixed = await page.request.patch(endpoint, {
    headers,
    data: { revision: saved.revision, detailed_outline: "甲\r\n甲\n乙" }
  });
  assert.equal(mixed.status(), 200);
  await page.reload();
  await button(page, "第 1 章").click();
  const edited = RuleResourceSchema.parse(await deleteFirstLine(page, panel, area, endpoint));
  assert.equal(edited.detailed_outline, "甲\n乙");

  console.log("第 1 章的安排已关联第 18 章，仍可不选安排创建第 1 章");
  const chapters = "/api/v1" + route + "/chapters";
  const target = await page.request.post(chapters, {
    headers: { ...headers, "Idempotency-Key": "chapter.create:" + createUuidV7() },
    data: { chapter_number: 18, title: "远山", volume_id: rule.volume_id }
  });
  assert.equal(target.status(), 201);
  const chapter = z.object({ data: ChapterResourceSchema }).parse(await target.json()).data;
  const linked = await page.request.post(
    "/api/v1" + route + "/materials/chapter_plan/" + rule.id + "/confirmations",
    {
      headers: { ...headers, "Idempotency-Key": "material.confirm:" + createUuidV7() },
      data: { chapter_id: chapter.id, chapter_revision: chapter.revision, revision: edited.revision }
    }
  );
  assert.equal(linked.status(), 201);
  await page.goto(route + "/chapters");
  const newChapter = form(page, "创建章节");
  await newChapter.getByLabel("章节号").fill("1");
  await newChapter.getByLabel("章节标题").fill("旅程的开始");
  await newChapter.getByText("已关联其他章节，不能用于新章。").waitFor();
  assert.ok(await newChapter.getByLabel("使用这份安排").isDisabled());
  assert.ok(await newChapter.getByLabel("暂不选安排").isChecked());
  await capture(shots, "linked-plan", newChapter);
  const first = await submit(page, control(newChapter, "创建章节"), chapters);
  assert.equal(ChapterResourceSchema.parse(await data(first)).chapter_number, 1);
  z.object({ rule_id: z.null() }).parse(first.request().postDataJSON());
  await page.waitForURL(route + "/chapters/*");
}

async function startChapter(page: Page, route: string, num: string) {
  await page.goto(route + "/chapters");
  const create = form(page, "创建章节");
  await create.getByLabel("章节号").fill(num);
  await create.getByLabel("章节标题").fill("夜车");
  const chapter = ChapterResourceSchema.parse(
    await data(await submit(page, button(page, "创建章节"), "/api/v1" + route + "/chapters"))
  );
  await page.waitForURL(route + "/chapters/" + chapter.id);
  await button(page, "开始写作").click();
  const panel = page.getByRole("region", { name: "编辑工作稿" });
  const rich = panel.getByRole("textbox", { name: "正文编辑区" });
  await rich.waitFor();
  assert.ok(await control(panel, "撤销").isDisabled());
  return { chapter, panel, rich };
}

async function manuscript(page: Page, route: string, shots: string) {
  console.log("正文富文本与源码逐步撤销，保存、清空、重开与跨书章隔离");
  const { chapter, panel, rich } = await startChapter(page, route, "2");
  await rich.click();
  await page.keyboard.insertText(line);
  await page.keyboard.insertText("雪。");
  await rich.press("Control+a");
  await rich.press("Backspace");
  assert.equal(await rich.textContent(), "");
  await control(panel, "撤销").click();
  assert.equal(await rich.textContent(), line + "雪。");
  await rich.press("Control+z");
  assert.equal(await rich.textContent(), line);
  await rich.press("Control+Shift+z");
  assert.equal(await rich.textContent(), line + "雪。");
  await control(panel, "重做").click();
  assert.equal(await rich.textContent(), "");
  await button(page, "显示格式标记").click();
  const area = panel.getByLabel("正文与格式标记");
  await compose(page, area);
  await steps(panel, area, "", true);
  const api = "/api/v1/chapters/" + chapter.id;
  async function save(expected: string) {
    const result = await submit(page, button(page, "保存工作稿"), api + "/draft", "PATCH");
    assert.equal(DraftPatchRequestSchema.parse(result.request().postDataJSON()).draft_content_temp, expected);
    await panel.getByText(/草稿已保存到作品/u).waitFor();
    const response = await page.request.get(api + "/workbench");
    assert.equal(response.status(), 200);
    const { data: state } = z.object({ data: ChapterWorkbenchSchema }).parse(await response.json());
    assert.equal(state.draft.draft_content_temp, expected);
    assert.ok(!state.approval && !state.report);
    return state.draft.draft_revision;
  }
  const saved = await save(changed);
  await capture(shots, "undo-source", panel);
  await control(panel, "重做").click();
  assert.equal(await text(area), "");
  const empty = await save("");
  assert.equal(empty, saved + 1);
  await button(page, "退出编辑").click();
  await button(page, "保留草稿稍后再编").click();
  await button(page, "继续编辑").waitFor();
  await page.reload();
  await button(page, "继续编辑").click();
  // 同一登录期只重开页面，跨登录的副本确认由手写路径单独验证。
  await button(page, "显示格式标记").waitFor();
  assert.equal(await button(page, "允许检查本机副本").count(), 0);
  await button(page, "显示格式标记").click();
  assert.equal(await text(area), "");
  assert.ok(await control(panel, "撤销").isDisabled());
  await button(page, "退出编辑").click();
  await button(page, "保留草稿稍后再编").click();
  await button(page, "继续编辑").waitFor();
  // 此页模拟暂停且没有安全结束证据。草稿从真实服务读取，任务与资格的对应关系另在数据库测试中核实。
  const metadata = (url: URL) => url.pathname === api;
  const eligibility = (url: URL) =>
    url.pathname === api + "/workbench" && url.searchParams.get("include_draft_eligibility") === "true";
  await page.route(metadata, async (request) => {
    const response = await request.fetch();
    const body = z.looseObject({ data: ChapterResourceSchema }).parse(await response.json());
    await request.fulfill({
      response,
      json: { ...body, data: { ...body.data, status: "DRAFTING", draft_substate: "paused" } }
    });
  });
  await page.route(eligibility, async (request) => {
    const response = await request.fetch();
    const body = z.looseObject({ data: ChapterWorkbenchSchema }).parse(await response.json());
    assert.equal(body.data.draft_editable, true);
    await request.fulfill({ response, json: { ...body, data: { ...body.data, draft_editable: false } } });
  });
  try {
    await page.reload();
    const notice = page.getByText(/手写前将核实整章生成是否已安全结束/u);
    await notice.waitFor();
    assert.equal(await page.getByText(/可以先自己写|有草稿，可以继续写/u).count(), 0);
    await capture(shots, "paused-entry", notice.locator(".."));
    for (const name of ["改为手写", "继续编辑", "丢弃"]) assert.equal(await button(page, name).count(), 0);
    await button(page, "查看只读原文").waitFor();
    await button(page, "核实后手写").click();
    const denied = page.getByText(/尚未确认整章生成是否已安全结束/u);
    await denied.waitFor();
    await page.getByText(/这章还没有安排。想记录伏笔/u).waitFor();
    assert.equal(await page.getByText(/可以直接写正文/u).count(), 0);
    await button(page, "返回章节").waitFor();
    assert.equal(await panel.count(), 0);
    assert.equal(await button(page, "保存工作稿").count(), 0);
    await capture(shots, "paused-denied", denied.locator(".."));
  } finally {
    await page.unroute(eligibility);
    await page.unroute(metadata);
  }
  return { saved, empty };
}

export async function verifyEditHistory(page: Page, title: string, shots: string, sql: postgres.Sql) {
  const errors: string[] = [];
  page.on("pageerror", (e) => errors.push(e.name));
  const route = await newBook(page, title + " 回望");
  await outline(page, route, shots);
  await plan(page, route, shots);
  const revisions = await manuscript(page, route, shots);
  for (const next of [route, null]) {
    const book = next ?? (await newBook(page, title + " 别册"));
    const { panel } = await startChapter(page, book, "3");
    await button(page, "显示格式标记").click();
    const area = panel.getByLabel("正文与格式标记");
    await area.press("Control+z");
    assert.equal(await text(area), "");
    assert.ok((await control(panel, "撤销").isDisabled()) && (await control(panel, "重做").isDisabled()));
    await page.reload();
    await button(page, "开始写作").waitFor();
  }
  const rows =
    await sql`select id from llm_usage_events where project_id=${route.slice("/projects/".length)}`;
  assert.equal(rows.length, 0);
  assert.deepEqual(errors, []);
  return { ...revisions, staleOutline: 409, models: 0 };
}
