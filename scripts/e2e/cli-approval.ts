/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：同一网页授权和重登复核流程，按原操作逐条校对回执、来源与提交原文。
 */

import assert from "node:assert/strict";
import { sha256Hex } from "@narrative-maestro/core";
import {
  CliContributionReceiptSchema,
  CliStatusSchema,
  type CliContributionReceipt,
  type CliKind
} from "@narrative-maestro/shared";
import type { Page } from "playwright-core";
import { button } from "./chapter-fixture.ts";
import { reenter } from "./cli-author.ts";
import { open } from "./cli-browser.ts";
import type { SampleBook } from "./cli-manuscript.ts";
import type { Terminal } from "./cli-terminal.ts";

export interface Product {
  receipt: CliContributionReceipt;
  text: string;
}
const names: Record<CliKind, RegExp> = {
  draft: /外部助手起草/u,
  discussion: /外部助手的讨论建议/u,
  review_note: /外部审阅意见/u
};

export async function authorize(page: Page, book: SampleBook, t: Terminal, question: string, chat = false) {
  const dialog = await open(page);
  const add = button(page, "新增授权");
  await dialog.getByLabel("配对码").or(add).first().waitFor();
  if (await add.isVisible()) await add.click();
  await dialog
    .getByLabel("配对码")
    .fill(t.code)
    .catch(() => {
      throw new Error("未能填入临时配对码");
    });
  await dialog.getByLabel("想请助手做什么").fill(question);
  await dialog.getByLabel("目标章节").selectOption(book.chapterId);
  await dialog.locator("summary").click();
  await dialog.getByRole("checkbox", { name: /渡口来信 · 工作稿/u }).check();
  if (chat) await dialog.getByRole("checkbox", { name: "让外部助手接着聊" }).check();
  for (const name of ["整章候选稿", "讨论建议", "审阅意见"])
    await dialog.getByRole("checkbox", { name, exact: true }).check();
  await button(page, "核对授权").click();
  await button(page, "确认授权").click();
  await button(page, "收回授权").waitFor();
  await button(page, "关闭").click();
  const g = CliStatusSchema.parse(await t.send({ op: "status" }));
  assert.equal(g.project_id, book.id);
  assert.equal(g.chapter_id, book.chapterId);
  assert.equal(Boolean(g.director_chat), chat);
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
  question: string
) {
  await reenter(page);
  await page.goto("/projects/" + book.id + "/chapters");
  const dialog = await open(page);
  await button(page, "外部助手的建议").click();
  for (const { receipt, text } of products) {
    await dialog.getByLabel("操作号（可选）").fill(receipt.operation_id);
    const result = page.waitForResponse(
      (r) =>
        r.ok() &&
        new URL(r.url()).pathname === book.path + "/cli-contributions" &&
        new URL(r.url()).searchParams.get("operation_id") === receipt.operation_id
    );
    await button(page, "查找").click();
    await result;
    await dialog.getByRole("button", { name: names[receipt.kind] }).click();
    const document = dialog.getByRole("document", { name: "建议原文" });
    await document.waitFor();
    assert.ok((await document.textContent()) === text, "网页查回的内容有变");
    const visible = await dialog.innerText();
    assert.ok(visible.includes(question) && visible.includes("工作稿") && names[receipt.kind].test(visible));
    assert.ok(!/原稿或材料有变化|审核通过|external_cli|operation_id|basis_id|grant_id/u.test(visible));
    if (receipt.kind === "review_note") assert.ok(visible.includes("仅供参考"));
    await button(page, "返回建议列表").click();
  }
  await button(page, "关闭").click();
}

export async function confirm(t: Terminal, record: CliContributionReceipt) {
  const read = CliContributionReceiptSchema.parse(
    await t.send({ op: "receipt", operation_id: record.operation_id })
  );
  assert.deepEqual(read, record);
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
