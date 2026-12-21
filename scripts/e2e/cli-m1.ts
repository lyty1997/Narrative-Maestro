/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：隔离样书的 CLI 与网页固定输入验收入口。
 */

import assert from "node:assert/strict";
import { isDeepStrictEqual } from "node:util";
import {
  CliChatReceiptSchema,
  CliContributionReceiptSchema,
  CliContextSchema,
  createUuidV7
} from "@narrative-maestro/shared";
import type { Page } from "playwright-core";
import { z } from "zod";
import { mkdtemp } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { verifyGrantSwitch } from "./cli-grant-switch.ts";
import { verifyRegistration } from "./cli-registration.ts";
import { verifyExternalAdoption } from "./cli-adoption.ts";
import { checkBrowsers, api, env } from "./cli-browser.ts";
import { useSample, type SampleBook } from "./cli-manuscript.ts";
import { authorize, revoke, viewProducts, checkSample, type Product } from "./cli-approval.ts";
import { button } from "./chapter-fixture.ts";
import { author, login, reenter, signOut } from "./cli-author.ts";
import { selectedHistory } from "./cli-dialogue.ts";
import { confirm, withTerminal } from "./cli-terminal.ts";

const question = "请另写一版结尾，说说构思，再给一条审阅意见。";
const original = "女船工在灯下验信，封蜡正中压着一瓣小小的梅花。\n她没拆信，转身去找从未见过的寄信人。";
const products = {
  discussion: "让梅花封印替寄信人说话，先让船工认出旧物。",
  draft: "她从袖中取出一枚旧印。\r\n梅花与蜡痕分毫不差。她解开缆绳，把信带回了家。  ",
  review_note: "若她从未见过寄信人，追寻的方向从何而来？可在开头先写梅花印。"
};

async function pendingOnly(page: Page, book: SampleBook) {
  const before = await book.audit();
  let selected = "";
  await withTerminal(
    api,
    async (t) => {
      const grant = await authorize(page, book, t, question, { chat: true });
      selected = grant.grant_id;
      assert.ok(!grant.pending_turn_id && grant.conversation_revision === 0);
      await checkSample(book, before, []);
    },
    "interrupt"
  );
  assert.ok(selected);
  // 工具已退出。网页主动留下待回答的问题，只允许多一条待答记录。
  await page.goto("/projects/" + book.id + "/inspiration");
  await page.getByLabel("提问对象").selectOption(selected);
  await page.getByLabel("问外部助手", { exact: true }).fill("下次再来讨论渡口的钟声。");
  await button(page, "交给外部助手").click();
  await page.getByText("等外部助手回答", { exact: true }).waitFor();
  await page.reload();
  await page.getByLabel("提问对象").selectOption(selected);
  await page.getByText("等外部助手回答", { exact: true }).waitFor();
  await checkSample(book, before, [], 0, 1);
  await revoke(page);
  await checkSample(book, before, [], 0, 1);
}

// 不关闭前台，也不先撤权。另一页退出后切到同名书，原问题不能被看到或补答。
async function switchAuthor(page: Page, book: SampleBook, twin: string) {
  const before = await book.audit();
  const content = "这句只和第一本书的作者讨论。";
  await withTerminal(
    api,
    async (t) => {
      const g = await authorize(page, book, t, question, { chat: true, allow: ["draft"] });
      const basis_id = g.basis_id;
      const expected_revision = before.messages;
      const asked = CliChatReceiptSchema.parse(
        await t.send({
          op: "director.chat",
          basis_id,
          expected_revision,
          content,
          operation_id: createUuidV7(),
          client_message_id: createUuidV7()
        })
      );
      const check = { op: "receipt", operation_id: asked.operation_id };
      assert.ok(isDeepStrictEqual(await t.send(check), asked));
      assert.equal((await selectedHistory(t)).pending_turn?.turn_id, asked.turn_id);
      await page.goto("/projects/" + book.id + "/inspiration");
      await page.getByLabel("提问对象").selectOption(g.grant_id);
      await page.getByText(content, { exact: true }).waitFor();
      const draft = page.getByLabel("问外部助手", { exact: true });
      await draft.fill("作者还没发出的追问");
      assert.ok((await draft.inputValue()) === "作者还没发出的追问");
      const tab = await page.context().newPage();
      await tab.goto("/projects/" + book.id + "/chapters");
      await signOut(tab);
      await draft.waitFor({ state: "detached" });
      await page.getByText(content, { exact: true }).waitFor({ state: "detached" });
      await login(page.request, true);
      const [other] = await Promise.all([
        page.waitForResponse(
          (r) =>
            r.request().method() === "GET" &&
            new URL(r.url()).pathname === "/api/v1/projects/" + twin + "/cli-grants"
        ),
        page.goto("/projects/" + twin + "/inspiration")
      ]);
      assert.equal(other.status(), 200);
      z.object({ data: z.tuple([]) }).parse(await other.json());
      await page.getByLabel("提问对象").waitFor();
      assert.equal(await page.getByLabel("提问对象").locator("option").count(), 1);
      assert.ok(!(await page.locator("body").innerText()).includes(content));
      assert.equal((await page.request.get(book.path + "/cli-grants")).status(), 404);
      for (const cmd of [
        { op: "status" },
        { op: "context" },
        { op: "director.history" },
        check,
        {
          op: "director.reply",
          basis_id,
          expected_revision,
          turn_id: asked.turn_id,
          operation_id: createUuidV7(),
          content: "换号前的迟到回答",
          executor: "codex"
        },
        { op: "submit", basis_id, kind: "draft", operation_id: createUuidV7(), text: "不得代交" }
      ])
        assert.ok(
          isDeepStrictEqual(await t.send(cmd), { error_code: "cli.grant_invalid" }),
          "旧前台仍有权限"
        );
      // 同一作者登录回来也不能恢复绑定在旧登录上的权限。
      await reenter(page);
      assert.ok((await book.draft()).draft_content_temp === original);
      assert.ok(isDeepStrictEqual(await t.send(check), { error_code: "cli.grant_invalid" }));
      assert.ok(isDeepStrictEqual(await t.send({ op: "context" }), { error_code: "cli.grant_invalid" }));
    },
    "isolated"
  );
  await checkSample(book, before, [], before.messages, before.pending + 1);
}

const shots = await mkdtemp(join(tmpdir(), "nm-cli-adopt-"));
console.log("外部候选验收目录", shots);
await checkBrowsers((context, _peer, width) => verifyGrantSwitch(context, width, shots));
await checkBrowsers(async (context, peer, width) => {
  const title = "冬夜渡口 · " + String(width);
  const twin = await author(peer.request, title, true);
  await useSample(context.request, title, async (book) => {
    assert.notEqual(twin.project.id, book.id);
    const page = await context.newPage();
    const errors: string[] = [];
    page.on("pageerror", (e) => errors.push(e.name));
    const shelf = "/projects/" + book.id + "/chapters";
    const todo = "待办 · 请帮我写一章，等我回来再讨论。";
    await book.save(todo);
    const passive = await book.audit();
    assert.equal(passive.results.length + passive.messages + passive.pending, 0);
    await verifyRegistration(page, book.id, title, shots);
    await page.goto(shelf);
    await button(page, "外部助手").waitFor();
    assert.ok((await book.draft()).draft_content_temp === todo);
    await checkSample(book, passive, []);
    await book.save(original);
    await page.reload();
    await pendingOnly(page, book);
    await page.goto(shelf);
    const initial = await book.audit();
    const received: Product[] = [];
    const denied = { error_code: "cli.grant_invalid" };
    await withTerminal(
      api,
      async (t) => {
        assert.ok(isDeepStrictEqual(await t.send({ op: "context" }), denied), "未配对时读取没有被拒绝");
        const grant = await authorize(page, book, t, question);
        const reading = CliContextSchema.parse(await t.send({ op: "context" }));
        assert.equal(reading.basis_id, grant.basis_id);
        assert.ok(
          reading.question === question &&
            reading.materials.length === 1 &&
            reading.materials[0]?.text === original
        );
        assert.ok(
          isDeepStrictEqual(await t.send({ op: "project.show", project_id: twin.project.id }), {
            error_code: "cli.resource_not_found"
          }),
          "同名他人作品未被拒绝"
        );
        for (const kind of ["discussion", "draft", "review_note"] as const) {
          const command = {
            op: "submit",
            operation_id: createUuidV7(),
            basis_id: grant.basis_id,
            kind,
            executor: kind === "draft" ? "antigravity" : kind === "discussion" ? "codex" : undefined,
            text: products[kind]
          };
          const receipt = CliContributionReceiptSchema.parse(await t.send(command));
          assert.equal(receipt.operation_id, command.operation_id);
          assert.equal(receipt.basis_id, grant.basis_id);
          assert.equal(receipt.project_id, book.id);
          assert.equal(receipt.chapter_id, book.chapterId);
          assert.equal(receipt.kind, kind);
          assert.equal(receipt.executor, command.executor);
          await confirm(t, receipt);
          assert.deepEqual(await t.send(command), receipt);
          received.push({ receipt, text: command.text });
        }
        await checkSample(book, initial, received);
        await revoke(page);
        const one = received[0];
        assert.ok(one);
        for (const command of [
          { op: "status" },
          { op: "context" },
          { op: "receipt", operation_id: one.receipt.operation_id },
          {
            op: "submit",
            operation_id: createUuidV7(),
            basis_id: grant.basis_id,
            kind: "draft",
            text: "不能交回"
          }
        ])
          assert.ok(isDeepStrictEqual(await t.send(command), denied), "收回后未按预期拒绝操作");
      },
      "isolated"
    );
    const path = book.path + "/cli-contributions";
    for (const { receipt } of received) {
      const stranger = await peer.request.get(env.web + path + "/" + receipt.contribution_id);
      assert.equal(stranger.status(), 404);
      const body = await stranger.text();
      assert.ok(!body.includes("梅花") && !body.includes(question));
    }
    await viewProducts(page, book, received, question);
    assert.ok((await book.draft()).draft_content_temp === original);
    await checkSample(book, initial, received);
    await switchAuthor(page, book, twin.project.id);
    assert.deepEqual(errors, []);
    console.log(
      "固定回归通过",
      width,
      "工作稿和 Git 旧版不变，讨论、候选、意见各 1，主消息、正式报告、调用用量与预留均为 0。"
    );
    console.log("已核对只存待办、终止前台进程、网页待答、收回、重登及待答期间跨窗口换号。");
    await signOut(page);
    await page.close();
  });
  await useSample(context.request, title + " · 选稿", async (book) => {
    const page = await context.newPage();
    const errors: string[] = [];
    page.on("pageerror", (e) => errors.push(e.name));
    await verifyExternalAdoption(page, book, shots);
    assert.deepEqual(errors, []);
  });
});
