/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：只在专用工作台以虚构作者走新书、创作、审核和历史恢复，逐步回读页面，不重试写入。
 */
import type { Locator, Page } from "playwright-core";
import { z } from "zod";
import { guard } from "./lab.ts";
import { creativeTitle } from "./fixture.ts";
import { button, type Author } from "./pages.ts";
import { freshTab, handwrite, conflict, preview, type Steps } from "./editor-exercises.ts";
import { observeWriter } from "./writer-observation.ts";

type Mark = (step: string) => void;
const form = (p: Page, name: string) => p.getByRole("form", { name, exact: true });
const region = (p: Page, name: string) => p.getByRole("region", { name, exact: true });
const body = (p: Page) => region(p, "当前已保存正文");
const hash = z.string().regex(/^[a-f0-9]{40}$/u);
const chapterName = "雾港来信";
const edited = "信封仍是干的。\n\n灯塔第三次熄灭时，阿宁展开了潮汐表。";
const revision = "子夜收到一封来自明天的信。";
const outlineName = "雾中的信号";
const idea = "守塔人收到一封来自明天的信，信封上还留着盐霜。";
const bookLink = (p: Page, title: string) => p.getByRole("link", { name: "打开作品：" + title, exact: true });
const navigate = (p: Page, name: string) =>
  p.getByRole("navigation", { name: "创作模块" }).getByRole("link", { name, exact: true }).click();
const current = (p: Page, title: string) =>
  region(p, "当前段落").getByRole("heading", { name: title, exact: true });
const ready = (p: Page) =>
  p.locator(
    '[data-director-stage-slot="true"][data-has-successful-pair="true"][data-main-turn-pending="false"]'
  );
async function book(page: Page, author: Author, report: Mark) {
  const run = /^nm-b-([0-9a-f]{24})$/u.exec(author.workspace)?.[1];
  guard(run && author.email === author.workspace + "@example.invalid");
  const title = creativeTitle(run);
  report("create-book");
  guard((await bookLink(page, title).count()) === 0);
  const create = form(page, "创建作品");
  await create.getByLabel("书名").fill(title);
  await create.getByLabel("让 Director 建议下一步").check();
  await button(create, "创建作品").click();
  const advance = button(page, "进入大纲阶段");
  await advance.waitFor({ timeout: 45000 });
  const path = new URL(page.url()).hash;
  const id = z.uuid().parse(/^#\/projects\/([0-9a-f-]+)\/inspiration$/u.exec(path)?.[1]);
  guard(id !== author.book.project && (await advance.isDisabled()));
  report("send-idea");
  await page.getByLabel("你的想法").fill(idea);
  await button(page, "发送消息").click();
  await ready(page).waitFor({ state: "attached", timeout: 45000 });
  report("read-idea");
  await freshTab(page, async (tab) => {
    await ready(tab).waitFor({ state: "attached" });
    await tab.getByText(idea, { exact: true }).waitFor();
  });
  await advance.click();
  return { id, title };
}

type Open = <T>(visit: (page: Page) => Promise<T>) => Promise<T>;

export async function editorRound(open: Open, author: Author, report: Mark, wire: Steps) {
  await wire.ack("creative");
  const prepared = await open((page) => prepareChapter(page, author, report, wire));
  // 预览出现时已通知写作机。旧浏览器与网关也已退出，双方均完成后才能重登。
  await wire.ack("paused");
  const saved = await open((page) => writeChapter(page, prepared, report, wire));
  report("restore-reopen");
  await open((page) => checkRestored(page, saved, report));
}
async function plan(page: Page, report: Mark) {
  report("outline");
  await button(page, "写第一段大纲").click();
  const create = form(page, "创建大纲段落");
  await create.getByLabel("标题").fill("第一幕");
  await create.getByLabel("正文").fill(idea);
  await button(create, "添加段落").click();
  await current(page, "第一幕").waitFor();
  await button(page, "继续新建").click();
  await create.getByLabel("标题").fill("初遇");
  z.uuid().parse(await create.getByLabel("上级段落").inputValue());
  await button(create, "添加段落").click();
  await current(page, "初遇").waitFor();
  await button(region(page, "新建大纲段落"), "收起").click();
  report("outline-edit");
  const edit = form(page, "编辑大纲段落");
  await edit.getByLabel("标题").fill(outlineName);
  await edit.getByLabel("正文").fill(revision);
  await edit.getByText("更多设置（可选）", { exact: true }).click();
  await edit.getByLabel("排列顺序").fill("7");
  await button(edit, "保存").click();
  await current(page, outlineName).waitFor();
  report("outline-reopen");
  await freshTab(page, async (tab) => {
    await tab.getByRole("button", { name: new RegExp(outlineName, "u") }).click();
    await current(tab, outlineName).waitFor();
    const saved = form(tab, "编辑大纲段落");
    guard((await saved.getByLabel("正文").inputValue()) === revision);
    await saved.getByText("更多设置（可选）", { exact: true }).click();
    guard((await saved.getByLabel("排列顺序").inputValue()) === "7");
    guard((await tab.locator('li[data-outline-depth="1"]').filter({ hasText: "第一幕" }).count()) === 1);
    guard((await tab.locator('li[data-outline-depth="2"]').filter({ hasText: outlineName }).count()) === 1);
  });
  report("rule");
  await navigate(page, "章节安排");
  await button(page, "创建安排").click();
  const rule = form(page, "创建章节安排");
  await rule.getByLabel("章节号").fill("1");
  await rule.getByLabel("本章细纲").fill(revision);
  await button(rule, "创建安排").click();
  await button(page, "第 1 章").waitFor();
  await navigate(page, "章节创作");
  report("chapter");
  const chapter = form(page, "创建章节");
  await chapter.getByLabel("章节号").fill("1");
  await chapter.getByLabel("章节标题").fill(chapterName);
  await chapter.getByText(revision, { exact: true }).waitFor();
  await chapter.getByLabel("使用这份安排").check();
  await button(chapter, "创建章节").click();
  await button(page, "生成章节").waitFor();
}
async function review(page: Page, report: Mark) {
  const prepare = button(page, "准备审核决定");
  report("review");
  const panel = region(page, "章节审核");
  await panel.getByText(/审核结论 · /u).waitFor();
  const detail = panel.locator("details").filter({ hasText: "查看审核版本和编号" });
  await detail.locator("summary").click();
  const refs = await detail.locator("code").allTextContents();
  const first = hash.parse(refs[0]);
  guard(first === refs[1]);
  const original = await body(page).textContent();
  guard(typeof original === "string" && original.trim().length > 0 && original !== edited);
  report("decision");
  await prepare.click();
  await button(page, "确认通过").click();
  await button(page, "提交决定 · 确认通过").click();
  await page.getByText(/正式版已通过。/u).waitFor();
  return { first, original };
}
const history = (p: Page) => p.getByRole("list", { name: "版本列表" });
const versionRow = (p: Page, ref: string) =>
  history(p)
    .getByRole("listitem")
    .filter({ has: p.getByText(ref, { exact: true }) });
async function openVersion(p: Page, row: Locator, text: string) {
  await row.getByRole("button", { name: /查看正文/u }).click();
  const visible = region(p, "历史正文").locator("pre").filter({ hasText: text });
  await visible.waitFor();
  guard((await visible.textContent()) === text);
}
async function save(page: Page, report: Mark) {
  report("editor");
  await button(page, "编辑章节正文").click();
  await button(page, "显示格式标记").click();
  const editor = region(page, "作者编辑");
  const source = editor.getByRole("textbox", { name: "正文与格式标记" });
  await source.fill(edited);
  await editor.getByText(/草稿已保存到作品/u).waitFor();
  guard((await source.inputValue()) === edited);
  report("save-version");
  await button(page, "保存版本").click();
  const modal = page.getByRole("dialog", { name: "保存版本" });
  await modal.getByLabel("保存后重新提交审核").uncheck();
  await modal.getByText("查看待保存的正文", { exact: true }).click();
  guard((await modal.locator("pre").textContent()) === edited);
  await button(modal, "确认保存").click();
  await editor
    .getByText(/已保存版本/u)
    .first()
    .waitFor();
}
async function restore(page: Page, first: string, original: string, report: Mark) {
  report("published");
  await body(page).waitFor();
  guard((await body(page).textContent()) === edited);
  await button(page, "查看版本历史").click();
  const list = history(page);
  await list.waitFor();
  const active = list.getByRole("listitem").filter({ hasText: "当前正式版" });
  const second = hash.parse(await active.locator("code").textContent());
  guard(second !== first);
  report("history");
  await openVersion(page, versionRow(page, first), original);
  await page.getByRole("combobox", { name: "起点版本" }).selectOption(first);
  await page.getByRole("combobox", { name: "终点版本" }).selectOption(second);
  await button(page, "查看差异").click();
  await region(page, "历史版本差异").waitFor();
  report("restore");
  await button(page, "恢复此版本").click();
  const confirm = page.getByRole("dialog", { name: "恢复到这个版本？" });
  await confirm.getByText("查看两个版本的编号", { exact: true }).click();
  const refs = await confirm.locator("code").allTextContents();
  guard(refs[0] === second && refs[1] === first);
  await confirm.getByLabel("恢复后重新提交审核").uncheck();
  await button(confirm, "确认恢复").click();
  await page.getByText(/已恢复正文并保存为新版本/u).waitFor();
  return second;
}
export async function prepareChapter(p: Page, a: Author, report: Mark, wire: Steps) {
  const project = await book(p, a, report);
  await plan(p, report);
  const path = new URL(p.url()).hash;
  guard(path.startsWith("#/projects/" + project.id + "/chapters/"));
  z.uuid().parse(path.split("/").at(-1));
  await handwrite(p, false, report);
  const attempts = await observeWriter(p, project.id, undefined, async () => {
    await freshTab(p, (tab) => conflict(tab, wire, report));
    await freshTab(p, (tab) => preview(tab, undefined, wire, report));
  });
  return { project, path, attempts };
}
type Prepared = Awaited<ReturnType<typeof prepareChapter>>;

async function reopen(p: Page, { project, path }: Pick<Prepared, "project" | "path">) {
  const link = bookLink(p, project.title);
  await link.waitFor();
  guard((await link.getAttribute("href"))?.split("/").includes(project.id));
  await link.click();
  await navigate(p, "章节创作");
  await p.getByRole("link", { name: new RegExp(chapterName, "u") }).click();
  guard(new URL(p.url()).hash === path);
}

export async function writeChapter(p: Page, saved: Prepared, report: Mark, wire: Steps) {
  await reopen(p, saved);
  await handwrite(p, true, report);
  const { project, path } = saved;
  let approved: Awaited<ReturnType<typeof review>> | undefined;
  await freshTab(p, async (tab) => {
    await observeWriter(
      tab,
      project.id,
      saved.attempts,
      async (closing) => {
        await preview(tab, closing, wire, report);
        report("writer-result");
        await button(tab, "准备审核决定").waitFor({ timeout: 45000 });
      },
      report
    );
    approved = await review(tab, report);
  });
  guard(approved);
  const { first, original } = approved;
  report("approved");
  let second = "";
  await freshTab(p, async (tab) => {
    await body(tab).waitFor();
    guard((await body(tab).textContent()) === original);
    await save(tab, report);
  });
  await freshTab(p, async (read) => {
    second = await restore(read, first, original, report);
  });
  guard(second);
  return { project, path, original, first, second };
}
export async function checkRestored(p: Page, saved: Awaited<ReturnType<typeof writeChapter>>, report: Mark) {
  const { original, first, second } = saved;
  await reopen(p, saved);
  await body(p).waitFor();
  guard((await body(p).textContent()) === original);
  report("history-reopen");
  await button(p, "查看版本历史").click();
  const rows = history(p).getByRole("listitem");
  const third = hash.parse(await rows.filter({ hasText: "当前正式版" }).locator("code").textContent());
  guard(new Set([first, second, third]).size === 3);
  await openVersion(p, versionRow(p, second), edited);
  await openVersion(p, versionRow(p, first), original);
}
