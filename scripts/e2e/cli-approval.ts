/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：同一网页授权和重登复核流程，按原操作逐条校对回执、来源与提交原文。
 */

import assert from "node:assert/strict";
import { sha256Hex } from "@narrative-maestro/core";
import {
  cliExecutorLabel,
  CliStatusSchema,
  type CliContributionReceipt,
  type CliKind
} from "@narrative-maestro/shared";
import type { Page } from "playwright-core";
import { button } from "./chapter-fixture.ts";
import { reenter } from "./cli-author.ts";
import { open } from "./cli-browser.ts";
import type { SampleBook } from "./cli-manuscript.ts";
import type { SharedMessage } from "./cli-handoff.ts";
import type { Terminal } from "./cli-terminal.ts";

export interface Product {
  receipt: CliContributionReceipt;
  text: string;
}
const actionNames: Record<CliKind, string> = {
  draft: "整章候选稿",
  discussion: "讨论建议",
  review_note: "审阅意见"
};
interface Permissions {
  chat?: boolean;
  allow?: readonly CliKind[];
  history?: readonly SharedMessage[];
}

export async function authorize(
  page: Page,
  book: SampleBook,
  t: Terminal,
  question: string,
  { chat = false, allow = ["draft", "discussion", "review_note"], history = [] }: Permissions = {}
) {
  const dialog = await open(page);
  const add = button(page, "新增授权");
  await dialog.getByLabel("作品分享码").or(add).first().waitFor();
  if (await add.isVisible()) await add.click();
  await dialog
    .getByLabel("作品分享码")
    .fill(t.code)
    .catch(() => {
      throw new Error("未能填入临时作品分享码");
    });
  await dialog.getByLabel("想请助手做什么").fill(question);
  await dialog.getByLabel("目标章节").selectOption(book.chapterId);
  await dialog.getByText(/允许阅读的材料 · 已选/u).click();
  await dialog.getByRole("checkbox", { name: /渡口来信 · 工作稿/u }).check();
  if (chat) await dialog.getByRole("checkbox", { name: "让外部助手接着聊" }).check();
  for (const kind of allow)
    await dialog.getByRole("checkbox", { name: actionNames[kind], exact: true }).check();
  if (history.length) {
    await button(page, "预览旧对话").click();
    // 这本样书最多四组旧问答。重问同一句时按完整问答定位，仍有歧义就停止。
    const pair = dialog.locator("div:has(> label > input[type=checkbox])");
    for (let index = 0; index < history.length; index += 2) {
      const q = history[index];
      const a = history[index + 1];
      assert.ok(q?.role === "user" && a?.role === "director" && a.reply_to_message_id === q.id);
      const row = pair
        .filter({ has: page.getByText(q.content, { exact: true }) })
        .filter({ has: page.getByText(a.content, { exact: true }) });
      await row.getByRole("checkbox", { name: "共享这组问答" }).check();
    }
  }
  await page.getByRole("checkbox", { name: "使用旧版本机前台", exact: true }).check();
  await button(page, "核对授权").click();
  if (history.length) {
    await dialog
      .getByRole("heading", { name: "共享以下 " + String(history.length / 2) + " 组完整问答" })
      .waitFor();
    const text = await dialog.textContent();
    assert.ok(
      text && !text.includes("私签") && history.every((m) => text.includes(m.content)),
      "历史预览不符"
    );
  }
  await button(page, "确认授权").click();
  await button(page, "收回授权").waitFor();
  await button(page, "关闭").click();
  const g = CliStatusSchema.parse(await t.send({ op: "status" }));
  assert.equal(g.project_id, book.id);
  assert.equal(g.chapter_id, book.chapterId);
  assert.equal(Boolean(g.director_chat), chat);
  assert.deepEqual(new Set(g.allow), new Set(allow));
  assert.deepEqual(new Set(g.history_message_ids), new Set(history.map((m) => m.id)));
  assert.deepEqual(g.materials, [
    { id: book.chapterId, kind: "draft", revision: (await book.draft()).draft_revision }
  ]);
  return g;
}
export async function revoke(page: Page) {
  await open(page);
  await button(page, "收回授权").click();
  await button(page, "收回授权").waitFor({ state: "hidden" });
  await button(page, "关闭").click();
}
export async function viewProducts(
  page: Page,
  book: SampleBook,
  products: readonly Product[],
  question: string,
  stale = false
) {
  await reenter(page);
  await page.goto("/projects/" + book.id + "/chapters");
  const dialog = await open(page);
  await button(page, "外部助手的建议").click();
  for (const { receipt, text } of products) {
    await dialog.getByLabel("交稿编号（可选）").fill(receipt.operation_id);
    const result = page.waitForResponse(
      (r) =>
        r.ok() &&
        new URL(r.url()).pathname === book.path + "/cli-contributions" &&
        new URL(r.url()).searchParams.get("operation_id") === receipt.operation_id
    );
    await button(page, "查找").click();
    await result;
    const row = dialog.getByRole("button", { name: actionNames[receipt.kind] });
    await row.getByText(cliExecutorLabel(receipt.executor), { exact: true }).waitFor();
    await row.click();
    const document = dialog.getByRole("document", { name: "建议原文" });
    await document.waitFor();
    assert.ok((await document.textContent()) === text, "网页查回的内容有变");
    const visible = await dialog.innerText();
    assert.ok(
      visible.includes(question) && visible.includes("工作稿") && visible.includes(actionNames[receipt.kind])
    );
    await dialog
      .getByRole("region", { name: "建议详情" })
      .getByText(cliExecutorLabel(receipt.executor), { exact: true })
      .waitFor();
    assert.equal(visible.includes("原稿或材料有变化"), stale);
    assert.ok(!/审核通过|external_cli|operation_id|basis_id|grant_id/u.test(visible));
    if (receipt.kind === "review_note") assert.ok(visible.includes("这份意见不影响本章的审核结果"));
    await button(page, "返回建议列表").click();
  }
  await button(page, "关闭").click();
}

export type Snapshot = Awaited<ReturnType<SampleBook["audit"]>>;
export async function checkSample(
  book: SampleBook,
  initial: Snapshot,
  products: readonly Product[],
  messages = initial.messages,
  pending = initial.pending
) {
  const after = await book.audit();
  const results = products.map(({ receipt: r, text }) => ({
    id: r.contribution_id,
    kind: r.kind,
    source: r.source,
    project_id: r.project_id,
    basis_id: r.basis_id,
    operation_id: r.operation_id,
    digest: sha256Hex(text)
  }));
  const expected = [...initial.results, ...results].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  assert.deepEqual(after, { ...initial, messages, pending, results: expected });
}
