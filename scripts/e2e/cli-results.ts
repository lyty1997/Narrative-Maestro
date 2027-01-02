/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：通过临时作者、独立工具和真实浏览器核实收到的三类内容、稿件变化和失权。
 */

import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Locator, Page, APIRequestContext } from "playwright-core";
import { z } from "zod";
import {
  CliContributionReceiptSchema,
  CliContextSchema,
  createUuidV7,
  DraftPatchRequestSchema,
  type CliKind,
  type CliContributionReceipt
} from "@narrative-maestro/shared";
import {
  prepareChapter,
  prepareChapterInSession,
  observe,
  button,
  capture,
  type ChapterFixture
} from "./chapter-fixture.ts";
import { generate } from "./chapter-actions.ts";
import { withTerminal } from "./cli-terminal.ts";

import { reenter } from "./cli-author.ts";
import { env, api, peerApi, open, checkBrowsers } from "./cli-browser.ts";

const artifacts = await mkdtemp(join(tmpdir(), "nm-cli-history-"));
console.log("外部建议截图", artifacts);
async function writeDraft(request: APIRequestContext, fixture: ChapterFixture, text: string) {
  const {
    data: { csrf_token: csrf }
  } = z
    .object({ data: z.object({ csrf_token: z.string().min(1) }) })
    .parse(await (await request.get("/api/auth/csrf")).json());
  const current = await fixture.read();
  const data = DraftPatchRequestSchema.parse({
    chapter_revision: current.revision,
    draft_revision: current.draft_revision,
    base_git_ref: current.git_ref,
    draft_content_temp: text,
    draft_session_id: createUuidV7(),
    client_updated_at: new Date().toISOString()
  });
  const result = await request.patch(fixture.url + "/draft", { headers: { "X-CSRF-Token": csrf }, data });
  assert.equal(result.status(), 200);
  assert.ok((await fixture.draft()).draft_content_temp === text);
}
const names = { draft: "整章候选稿", discussion: "讨论建议", review_note: "审阅意见" };
const labels = {
  draft: "外部助手 · Antigravity",
  discussion: "外部助手",
  review_note: "外部助手 · Claude Code"
};
const products: Record<CliKind, string> = {
  draft: "潮水托起一颗星。🌙\r\n她把信折成船。\n  天色将明。  ",
  discussion: "她出城时，让钟声再响一次。\n<script>这里仅是手稿</script>  ",
  review_note: "第一章的天色与后文可能矛盾。\n请核对离城的时刻。  "
};
const question = "请试写另一个结尾，再指出一处前后矛盾。";
const original = "信纸上还留着一处水痕。\n月光照亮了河对岸。";
function inspect(dialog: Locator) {
  return dialog.getByRole("document", { name: "建议原文" });
}
async function checkText(dialog: Locator, kind: CliKind) {
  const document = inspect(dialog);
  await document.waitFor();
  assert.ok((await document.textContent()) === products[kind], "收到的原文、换行或尾空格被改写");
  assert.equal(await document.locator("*").count(), 0);
  const readable = await dialog.innerText();
  await dialog.getByRole("region", { name: "建议详情" }).getByText(labels[kind], { exact: true }).waitFor();
  assert.ok(readable.includes(question) && readable.includes(names[kind]));
  assert.ok(/工作稿 · 第\d+版/u.test(readable));
  assert.doesNotMatch(
    readable,
    /审核通过|已通过审核|grant_id|chapter_id|project_id|external_cli|basis_id|pair_code|review_note|operation_id|[a-f0-9]{8}-[a-f0-9-]{27}/iu
  );
  if (kind === "review_note") assert.ok(readable.includes("这份意见不影响本章的审核结果"));
}
async function list(page: Page) {
  const dialog = await open(page);
  await button(page, "外部助手的建议").click();
  await dialog.getByRole("button", { name: names.draft }).waitFor();
  return dialog;
}
async function show(dialog: Locator, kind: CliKind) {
  const row = dialog.getByRole("button", { name: names[kind] });
  await row.getByText(labels[kind], { exact: true }).waitFor();
  await row.click();
  await checkText(dialog, kind);
}
async function checkRefresh(page: Page, dialog: Locator, detail: string) {
  let resume!: () => void;
  const hold = new Promise<void>((resolve) => {
    resume = resolve;
  });
  await page.route(
    "**" + detail,
    async (route) => {
      const response = await route.fetch();
      await hold;
      await route.fulfill({ response });
    },
    { times: 1 }
  );
  await Promise.all([
    page.waitForRequest((r) => new URL(r.url()).pathname === detail),
    page.evaluate(async () => {
      window.dispatchEvent(new Event("focus"));
      await new Promise<void>((resolve) =>
        requestAnimationFrame(() => {
          resolve();
        })
      );
    })
  ]);
  const visible = await inspect(dialog).isVisible();
  const reply = page.waitForResponse((r) => new URL(r.url()).pathname === detail);
  resume();
  assert.ok((await reply).ok());
  await dialog.getByText(/原稿或材料有变化/u).waitFor();
  assert.equal(visible, false, "重新核对版本时仍在展示未经复核的旧建议");
}
async function submitTwin(page: Page, operation_id: string) {
  await withTerminal(api, async ({ code, send }) => {
    const dialog = await open(page);
    await dialog.getByLabel("作品分享码").fill(code);
    await dialog.getByLabel("想请助手做什么").fill("这本同名书的开场要怎么写？");
    await dialog.getByRole("checkbox", { name: "讨论建议" }).check();
    await page.getByRole("checkbox", { name: "使用旧版本机前台", exact: true }).check();
    await button(page, "核对授权").click();
    await button(page, "确认授权").click();
    await button(page, "收回授权").waitFor();
    const { basis_id } = CliContextSchema.parse(await send({ op: "context" }));
    const receipt = CliContributionReceiptSchema.parse(
      await send({ op: "submit", operation_id, basis_id, kind: "discussion", text: "先写城门外那声马嘶。" })
    );
    assert.equal(receipt.operation_id, operation_id);
    await button(page, "关闭").click();
  });
}
await checkBrowsers(async (context, peer, width) => {
  const request = context.request;
  const marker = await request.get("/nm-runtime-owner.txt", { maxRedirects: 0 });
  assert.equal(marker.status(), 200);
  assert.equal(await marker.text(), env.marker);
  const title = "河灯与夜渡 · " + String(width);
  const twin = await prepareChapter(
    peer.request,
    {
      ...env,
      credentials: {
        email: env.credentials.email.replace("chapters-", "other-"),
        password: z.uuid().parse(process.env["NM_PEER_PASSWORD"])
      }
    },
    title
  );
  const other = await prepareChapter(request, env, title + " 续篇");
  const fixture = await prepareChapterInSession(request, title);
  const project = fixture.chapter.project_id;
  const shelf = "/projects/" + project + "/chapters";
  const results = "/api/v1/projects/" + project + "/cli-contributions";
  const page = await context.newPage();
  const errors: string[] = [];
  page.on("pageerror", (e) => {
    errors.push(e.name);
  });
  await page.goto(shelf);
  const traffic = observe(context, fixture.url);
  await page.getByRole("link", { name: /秋雨入城/u }).click();
  const current = await generate(page, fixture, traffic);
  await writeDraft(request, fixture, original);
  await page.goto(shelf);
  const receipts = new Map<CliKind, CliContributionReceipt>();
  await withTerminal(api, async ({ code, send }) => {
    const dialog = await open(page);
    await dialog.getByLabel("作品分享码").fill(code);
    await dialog.getByLabel("想请助手做什么").fill(question);
    await dialog.getByLabel("目标章节").selectOption(fixture.chapter.id);
    const choices = dialog.getByRole("group", { name: /允许助手提交的内容/u });
    assert.ok(await choices.getByRole("checkbox", { name: "整章候选稿" }).isEnabled());
    assert.ok(await choices.getByRole("checkbox", { name: "审阅意见" }).isDisabled());
    await capture(artifacts, "choose-manuscript", choices);
    await dialog.getByText(/允许阅读的材料 · 已选/u).click();
    await dialog.getByRole("checkbox", { name: /秋雨入城 · 工作稿/u }).check();
    for (const name of ["整章候选稿", "讨论建议", "审阅意见"])
      await dialog.getByRole("checkbox", { name, exact: true }).check();
    await capture(artifacts, "all-three", choices);
    await page.getByRole("checkbox", { name: "使用旧版本机前台", exact: true }).check();
    await button(page, "核对授权").click();
    await dialog.getByText(/助手可以提交整章候选稿、讨论建议、审阅意见/u).waitFor();
    await button(page, "确认授权").click();
    await button(page, "收回授权").waitFor();
    const { materials, basis_id } = CliContextSchema.parse(await send({ op: "context" }));
    assert.ok(materials.length === 1 && materials[0]?.text === original);
    for (const kind of ["discussion", "review_note", "draft"] as const) {
      const operation_id = createUuidV7();
      const executor = kind === "draft" ? "antigravity" : kind === "discussion" ? undefined : "claude_code";
      const record = CliContributionReceiptSchema.parse(
        await send({ op: "submit", operation_id, basis_id, kind, text: products[kind], executor })
      );
      assert.equal(record.executor, executor);
      assert.deepEqual(await send({ op: "receipt", operation_id }), record);
      assert.equal(record.operation_id, operation_id);
      assert.equal(record.source, "external_cli");
      receipts.set(kind, record);
    }
    await button(page, "收回授权").click();
    await dialog
      .getByText(/已收回/u)
      .first()
      .waitFor();
    assert.deepEqual(await send({ op: "context" }), { error_code: "cli.grant_invalid" });
    await button(page, "关闭").click();
  });
  await reenter(page);
  await page.goto(shelf);
  for (const record of receipts.values()) {
    const response = await request.get(results + "/" + record.contribution_id);
    assert.equal(response.status(), 200);
    const original = z
      .object({ data: z.object({ executor: z.string().optional(), text: z.string() }) })
      .parse(await response.json()).data;
    assert.ok(
      original.executor === record.executor && original.text === products[record.kind],
      "交稿重登核对失败"
    );
  }
  console.log("撤权并重登后，三类原件与 CLI 原号回执署名、全文一致", width);
  const draft = receipts.get("draft");
  assert.ok(draft);
  const detailPath = results + "/" + draft.contribution_id;
  const peerPage = await peer.newPage();
  await peerPage.goto(env.web + "/projects/" + twin.chapter.project_id + "/chapters");
  await submitTwin(peerPage, draft.operation_id);
  await peerPage.close();
  let dialog = await list(page);
  await capture(artifacts, "list", dialog);
  await dialog.getByLabel("按章节查找").selectOption(fixture.chapter.id);
  await button(page, "查找").click();
  for (const kind of ["draft", "discussion", "review_note"] as const) {
    await show(dialog, kind);
    assert.equal(await dialog.getByText(/原稿或材料有变化/u).count(), 0);
    if (kind === "review_note") await capture(artifacts, "note", dialog);
    await button(page, "返回建议列表").click();
  }
  await dialog.getByLabel("交稿编号（可选）").fill(draft.operation_id);
  await button(page, "查找").click();
  await dialog.getByRole("button", { name: names.draft }).waitFor();
  assert.equal(await dialog.getByRole("button", { name: names.review_note }).count(), 0);
  await show(dialog, "draft");
  assert.equal((await fixture.read()).git_ref, current.git_ref);
  assert.ok((await fixture.draft()).draft_content_temp === original);

  const later = original + " 她已决定留在渡口。";
  await writeDraft(request, fixture, later);
  await checkRefresh(page, dialog, detailPath);
  await button(page, "关闭").click();
  await page.goto("/projects/" + other.chapter.project_id + "/chapters");
  await (await open(page)).getByLabel("作品分享码").waitFor();
  assert.ok(!(await page.locator("body").innerText()).includes(question));
  await button(page, "取消").click();
  await reenter(page);
  await page.goto(shelf);
  dialog = await list(page);
  await show(dialog, "draft");
  await dialog.getByText(/原稿或材料有变化/u).waitFor();
  await capture(artifacts, "stale", dialog);
  assert.match(await dialog.getByRole("listitem").innerText(), /第1章.*工作稿 · 第2版/u);
  assert.ok((await fixture.draft()).draft_content_temp === later);
  for (const path of [results, detailPath])
    assert.equal((await peer.request.get(env.web + path)).status(), 404);
  const wrong =
    "/api/v1/projects/" + other.chapter.project_id + "/cli-contributions/" + draft.contribution_id;
  assert.equal((await request.get(wrong)).status(), 404);
  const tab = await context.newPage();
  await tab.goto(shelf);
  const logout = tab.waitForResponse((r) => new URL(r.url()).pathname === "/api/auth/logout");
  await button(tab, "退出登录").click();
  assert.ok((await logout).ok());
  await dialog.waitFor({ state: "hidden" });
  assert.equal(await inspect(dialog).count(), 0);
  const login = await request.post(peerApi + "/api/auth/dev-login", {
    data: {
      email: env.credentials.email.replace("chapters-", "other-"),
      password: z.uuid().parse(process.env["NM_PEER_PASSWORD"])
    },
    maxRedirects: 0
  });
  assert.equal(login.status(), 200);
  await page.goto("/projects/" + twin.chapter.project_id + "/chapters");
  const twinDialog = await open(page);
  await button(page, "外部助手的建议").click();
  await twinDialog.getByLabel("交稿编号（可选）").fill(draft.operation_id);
  await button(page, "查找").click();
  await twinDialog.getByRole("button", { name: names.discussion }).click();
  await twinDialog.getByRole("region", { name: "建议详情" }).getByText("外部助手", { exact: true }).waitFor();
  await inspect(twinDialog).waitFor();
  assert.ok((await inspect(twinDialog).textContent()) === "先写城门外那声马嘶。");
  assert.ok(!(await page.locator("body").innerText()).includes(question));
  assert.equal((await request.get(detailPath)).status(), 404);
  assert.deepEqual(errors, []);
  console.log("建议验收通过", width, "三类原文、章节和交稿编号、重登、撤回、版本变化、同名书与跨窗口换号");
});
