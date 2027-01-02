/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：隔离联验中按编号选书，经网页追问并比对原轮回执，收回后再验旧前台失权。
 */

import assert from "node:assert/strict";
import { isDeepStrictEqual } from "node:util";
import {
  CliStatusSchema,
  CliContextSchema,
  CliChatReceiptSchema,
  CliProjectSchema,
  createUuidV7
} from "@narrative-maestro/shared";
import type { Page } from "playwright-core";
import { z } from "zod";
import { button } from "./chapter-fixture.ts";
import { revoke, type Product } from "./cli-approval.ts";
import { previewSingle } from "./cli-catalog-check.ts";
import { api } from "./cli-browser.ts";
import type { Rehearsal } from "./cli-console.ts";
import { command, selectedHistory, type Dialogue } from "./cli-dialogue.ts";
import type { SampleBook } from "./cli-manuscript.ts";
import { withTerminal } from "./cli-terminal.ts";

export async function findSample(
  page: Page,
  session: Rehearsal,
  title: string,
  book: SampleBook,
  other: string
) {
  await page.goto("/projects");
  await page.getByRole("form", { name: "创建作品" }).waitFor();
  assert.notEqual(book.id, other);
  await withTerminal(
    api,
    async (t) => {
      const question = "只核对这本书的书名和编号。";
      await page.goto("/projects/" + book.id + "/chapters");
      const dialog = await previewSingle(page, t.code, question);
      await dialog.getByRole("heading", { name: title, exact: true }).waitFor();
      await button(page, "确认授权").click();
      await button(page, "收回授权").waitFor();
      const granted = CliStatusSchema.parse(await t.send({ op: "status" }));
      assert.equal(granted.project_id, book.id);
      assert.deepEqual(granted.materials, []);
      assert.deepEqual(granted.allow, []);
      const search = await command(
        session,
        "请用 project search 加书名查找《" + title + "》。",
        "project.search"
      );
      assert.ok(search.op === "project.search" && title.includes(search.q), "未按样书标题查询");
      const {
        items: [item]
      } = z
        .strictObject({ items: z.tuple([CliProjectSchema]), next_cursor: z.null() })
        .parse(await t.send(search));
      assert.ok(item.title === title && item.project_id === book.id, "同名书归属错误");
      const show = await command(
        session,
        "找到《" + title + "》。请用 project show 核对作品编号 " + item.project_id,
        "project.show"
      );
      assert.ok(show.op === "project.show" && show.project_id === item.project_id);
      assert.ok(isDeepStrictEqual(await t.send(show), item), "书目详情与所选原书不符");
      assert.ok(
        isDeepStrictEqual(await t.send({ op: "project.show", project_id: other }), {
          error_code: "cli.resource_not_found"
        })
      );
      const context = CliContextSchema.parse(await t.send({ op: "context" }));
      assert.equal(context.question, question);
      assert.deepEqual(context.materials, []);
      assert.deepEqual(await t.send({ op: "director.history" }), { error_code: "cli.scope_denied" });
      await button(page, "收回授权").click();
      await button(page, "收回授权").waitFor({ state: "hidden" });
      await button(page, "关闭").click();
      assert.ok(isDeepStrictEqual(await t.send(show), { error_code: "cli.grant_invalid" }));
      await page.goto("/projects/" + item.project_id + "/chapters");
      await button(page, "外部助手").waitFor();
      console.log("作品编号核对一致，取材仅见原问题，同名他书、越权读历史和撤回后检索均已拒绝。");
    },
    "isolated"
  );
}

export async function askOnPage(page: Page, book: SampleBook, talk: Dialogue, question: string) {
  const {
    auth: { grant },
    t,
    revision
  } = talk;
  await page.goto("/projects/" + book.id + "/inspiration");
  await page.getByLabel("提问对象").selectOption(grant.grant_id);
  await page.getByLabel("问外部助手", { exact: true }).fill(question);
  const [response] = await Promise.all([
    page.waitForResponse(
      (r) =>
        r.request().method() === "POST" &&
        new URL(r.url()).pathname === book.path + "/cli-grants/" + grant.grant_id + "/director/turns"
    ),
    button(page, "交给外部助手").click()
  ]);
  assert.equal(response.status(), 201);
  const { data: r } = z.object({ data: CliChatReceiptSchema }).parse(await response.json());
  await page.getByText("等外部助手回答", { exact: true }).waitFor();
  const { pending_turn: q } = await selectedHistory(t);
  assert.ok(
    q?.turn_id === r.turn_id &&
      q.client_message_id === r.client_message_id &&
      q.content === question &&
      r.content === question &&
      r.project_id === book.id &&
      q.basis_id === grant.basis_id &&
      r.basis_id === q.basis_id &&
      q.expected_revision === revision &&
      r.conversation_revision === revision,
    "网页与前台待答不一致"
  );
  assert.ok(
    isDeepStrictEqual(await t.send({ op: "receipt", operation_id: r.operation_id }), r),
    "网页提问回执不符"
  );
  return q;
}

export async function withdraw(page: Page, talk: Dialogue, products: readonly Product[]) {
  await revoke(page);
  const { grant } = talk.auth;
  for (const cmd of [
    { op: "status" },
    { op: "context" },
    { op: "director.history" },
    { op: "project.show", project_id: grant.project_id },
    ...products.map((p) => ({ op: "receipt", operation_id: p.receipt.operation_id })),
    {
      op: "director.chat",
      operation_id: createUuidV7(),
      client_message_id: createUuidV7(),
      expected_revision: talk.revision,
      basis_id: grant.basis_id,
      content: "撤回后不能再问"
    },
    {
      op: "submit",
      kind: "draft",
      basis_id: grant.basis_id,
      operation_id: createUuidV7(),
      text: "撤回后不能交回"
    }
  ]) {
    assert.ok(
      isDeepStrictEqual(await talk.t.send(cmd), { error_code: "cli.grant_invalid" }),
      "撤回后操作未被拒绝"
    );
  }
}
