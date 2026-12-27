/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：双作者真实网页和前台进程同步核对历史、重登、换助手、回执丢失及授权撤回。
 */

import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createUuidV7,
  CliStatusSchema,
  CliHistorySchema,
  CliChatReceiptSchema,
  CliReplyReceiptSchema,
  DirectorMessageCreateResponseSchema,
  DirectorMessageResourceSchema,
  DirectorSideMessageCreateResponseSchema,
  SourcedDirectorHistorySchema,
  type CliExecutor,
  type CliHistory
} from "@narrative-maestro/shared";
import type { Page, Locator, APIRequestContext } from "playwright-core";
import { z } from "zod";
import { api, env, open, checkBrowsers } from "./cli-browser.ts";
import { author, login } from "./cli-author.ts";
import { button } from "./chapter-fixture.ts";
import { withTerminal, type Terminal } from "./cli-terminal.ts";

const artifacts = await mkdtemp(join(tmpdir(), "nm-cli-history-"));
console.log("对话回归截图", artifacts);
const privateQuestion = "封蜡里藏着一枚青铜扣。";
const sideQuestion = "这个分支试试让纸鹤变成白猫。";
const otherQuestion = "山魈只在雪夜敲门。";
const sharedQuestion = "见到信封上陌生的字迹，守桥人会怎么做？";
type Author = Awaited<ReturnType<typeof author>>;

async function station(a: Author, content: string) {
  return DirectorMessageCreateResponseSchema.parse(
    await a.post(a.path + "/director/messages", "director.message.create", {
      client_message_id: createUuidV7(),
      response_mode: "sync",
      content
    })
  );
}
async function side(request: APIRequestContext, a: Author, anchor: string) {
  const url = a.path + "/director/side-threads/" + createUuidV7();
  const result = await request.put(url, { headers: a.headers, data: { anchor_message_id: anchor } });
  assert.ok(result.ok(), "创建旁路 HTTP " + String(result.status()));
  const reply = await request.post(url + "/messages", {
    headers: a.headers,
    data: {
      client_message_id: createUuidV7(),
      response_mode: "sync",
      content: sideQuestion
    }
  });
  assert.ok(reply.ok(), "旁路发言 HTTP " + String(reply.status()));
  const checked = z.object({ data: DirectorSideMessageCreateResponseSchema }).parse(await reply.json());
  assert.ok(checked.data.user_message.content === sideQuestion);
}
function noLeaks(value: unknown) {
  const serialized = JSON.stringify(value);
  for (const marker of [privateQuestion, sideQuestion, otherQuestion])
    assert.ok(!serialized.includes(marker), "越界历史");
}
async function shot(region: Locator, name: string) {
  assert.ok(
    await region.evaluate(
      (el) =>
        el.scrollWidth <= el.clientWidth + 1 && document.documentElement.scrollWidth <= window.innerWidth + 1
    )
  );
  assert.ok(
    !/grant_id|project_id|external_cli|codex_subagent|external_agent|claude_code|basis_id|operation_id|reply_to_message_id|history_message_ids|[a-f0-9]{8}-[a-f0-9-]{27}/iu.test(
      await region.innerText()
    )
  );
  await region.screenshot({ path: join(artifacts, name + ".png"), animations: "disabled" });
}
async function pair(page: Page, code: string, width: number, again = false) {
  const dialog = await open(page);
  if (again) await button(page, "新增授权").click();
  await dialog.getByLabel("作品分享码").fill(code);
  await dialog.getByLabel("想请助手做什么").fill("一起推敲守桥人的动机。");
  const chat = dialog.getByRole("checkbox", { name: "让外部助手接着聊" });
  assert.ok(!(await chat.isChecked()));
  await button(page, "预览旧对话").click();
  const choices = dialog.getByRole("checkbox", { name: "共享这组问答" });
  await choices.first().waitFor();
  if (!again) assert.equal(await choices.count(), 3);
  else {
    assert.deepEqual(
      (await dialog.locator("strong").allTextContents()).filter((v) => v.startsWith("外部助手")),
      ["外部助手 · Codex 子代理", "外部助手 · Codex"]
    );
  }
  await choices.first().check();
  if (!again) await choices.nth(2).check();
  assert.ok(!(await chat.isChecked()));
  const legacy = dialog.getByRole("checkbox", { name: "使用旧版本机前台", exact: true });
  await legacy.check();
  if (!again) {
    await button(page, "核对授权").click();
    await dialog.getByText(/下面的对话如果引用了原文，助手也能看到/u).waitFor();
    await dialog.getByText(/仅供阅读。助手不能在书中回复或交稿/u).waitFor();
    await button(page, "返回修改").click();
    assert.ok(!(await chat.isChecked()));
  }
  await chat.check();
  assert.ok(await legacy.isChecked());
  await button(page, "核对授权").click();
  await dialog.getByText(again ? "共享以下 1 组完整问答" : "共享以下 2 组完整问答").waitFor();
  noLeaks(await dialog.innerText());
  if (!again) {
    assert.ok((await dialog.innerText()).includes(sharedQuestion));
    await shot(dialog, String(width) + "-preview");
  } else {
    assert.equal(await dialog.getByText("外部助手 · Codex 子代理", { exact: true }).count(), 1);
    assert.equal(await dialog.getByText("外部助手 · Codex", { exact: true }).count(), 0);
    await shot(dialog, String(width) + "-selected");
  }
  await button(page, "确认授权").click();
  await button(page, "收回授权").waitFor();
  await button(page, "关闭").click();
}
async function read(terminal: Terminal, query: object = {}) {
  const result = await terminal.send({ op: "director.history", ...query });
  noLeaks(result);
  const { next_cursor, ...data } = z.looseObject({ next_cursor: z.string().min(1).nullable() }).parse(result);
  return { ...CliHistorySchema.parse(data), next_cursor };
}
async function answer(t: Terminal, content: string, executor: CliExecutor) {
  const pending = (await read(t)).pending_turn;
  assert.ok(pending);
  const command = {
    op: "director.reply",
    basis_id: pending.basis_id,
    expected_revision: pending.expected_revision,
    turn_id: pending.turn_id,
    operation_id: createUuidV7(),
    content,
    executor
  };
  const receipt = CliReplyReceiptSchema.parse(await t.send(command));
  assert.equal(receipt.executor, executor);
  assert.equal(receipt.user_message_id, pending.client_message_id);
  assert.equal(receipt.assistant_sequence, pending.expected_revision + 2);
  return receipt;
}
async function compare(request: APIRequestContext, path: string, h: CliHistory) {
  const url = path + "/director/messages";
  const legacy = z
    .object({ data: z.array(DirectorMessageResourceSchema) })
    .parse(await (await request.get(url)).json());
  const web = z
    .object({ data: SourcedDirectorHistorySchema })
    .parse(await (await request.get(url + "?include_source=true")).json()).data;
  assert.equal(web.conversation_revision, h.conversation_revision);
  assert.deepEqual(
    web.messages.map((m) => m.id),
    legacy.data.map((m) => m.id)
  );
  for (const m of h.messages) {
    const same = web.messages.find((x) => x.id === m.id);
    assert.ok(m.content === same?.content && m.role === same.role);
    assert.equal(m.sequence, same.sequence);
    assert.equal(m.reply_to_message_id, same.reply_to_message_id);
    assert.equal(m.source, same.source);
    assert.equal(m.executor, same.executor);
  }
}
async function webQuestion(page: Page, path: string, grantId: string, t: Terminal) {
  await page.getByLabel("提问对象").selectOption(grantId);
  const text = "如果他认出信是自己写的呢？";
  const field = page.getByLabel("问外部助手", { exact: true });
  await field.fill(text);
  const target = env.web + path + "/cli-grants/" + grantId + "/director/turns";
  const keys: string[] = [];
  page.on("request", (req) => {
    if (req.url() === target) keys.push(req.headers()["idempotency-key"] ?? "");
  });
  // 首次已提交，切断回浏览器的响应。网页只能复用原身份核对。
  await page.route(
    target,
    async (route) => {
      const confirmation = await route.fetch();
      assert.equal(confirmation.status(), 201);
      await route.abort("connectionclosed");
    },
    { times: 1 }
  );
  await button(page, "交给外部助手").click();
  await page.getByText(/还不确定问题是否送达/u).waitFor();
  await button(page, "核对原问题").waitFor();
  assert.ok((await field.inputValue()) === text);
  const before = (await read(t)).pending_turn;
  assert.ok(before?.content === text);
  await button(page, "核对原问题").click();
  await page.getByText("等外部助手回答", { exact: true }).waitFor();
  const after = (await read(t)).pending_turn;
  assert.ok(after?.turn_id === before.turn_id);
  assert.ok(keys.length === 2 && keys[0] && keys[0] === keys[1]);
  assert.ok((await field.inputValue()) === "");
}
async function stationAdvances(page: Page, t: Terminal) {
  const target = page.getByLabel("提问对象");
  const grant = CliStatusSchema.parse(await t.send({ op: "status" }));
  await target.selectOption(grant.grant_id);
  const field = page.getByLabel("问外部助手", { exact: true });
  const text = "桥上的雾是谁先发现的？";
  await field.fill(text);
  await button(page, "交给外部助手").click();
  await page.getByText("等外部助手回答", { exact: true }).waitFor();
  const old = (await read(t)).pending_turn;
  assert.ok(old?.content === text);
  await target.selectOption("");
  await page.getByLabel("你的想法", { exact: true }).fill(privateQuestion);
  await button(page, "发送消息").click();
  const list = page.getByRole("list", { name: "对话记录（按时间排序）" });
  await list.getByText("站内 Director", { exact: true }).nth(3).waitFor();
  // 站内控制器完成刷新，已有的外部来源仍然可见。
  assert.deepEqual(await names(list), [
    "外部助手 · Codex",
    "外部助手 · Codex 子代理",
    "外部助手 · Antigravity"
  ]);
  await target.selectOption(grant.grant_id);
  await button(page, "刷新问答").click();
  await page.getByText(/对话已有更新，请先看看新消息/u).waitFor();
  await button(page, "放回输入框").click();
  assert.ok((await field.inputValue()) === text);
  const after = await read(t);
  assert.equal(after.pending_turn, null);
  assert.equal(after.conversation_revision, old.expected_revision + 2);
  assert.deepEqual(
    await t.send({
      op: "director.reply",
      turn_id: old.turn_id,
      expected_revision: old.expected_revision,
      basis_id: old.basis_id,
      operation_id: createUuidV7(),
      content: "这句不能拼入新消息。",
      executor: "antigravity"
    }),
    { error_code: "director.turn_superseded" }
  );
  await button(page, "交给外部助手").click();
  await page.getByText("等外部助手回答", { exact: true }).waitFor();
  const resumed = (await read(t)).pending_turn;
  assert.ok(resumed?.content === text && resumed.turn_id !== old.turn_id);
  await answer(t, "让送信的孩子指着桥下，说雾从水里升起来了。", "antigravity");
  await button(page, "刷新问答").click();
  await list.getByText("外部助手 · Antigravity", { exact: true }).nth(1).waitFor();
}
async function names(list: Locator) {
  return (await list.locator("li strong").allTextContents()).filter((value) => value.startsWith("外部助手"));
}

// 使用旧前台的可控声明生成跨页历史，不调用助手。先前两次授权只向第二位助手分享过一组。
async function paged(page: Page, t: Terminal, width: number) {
  const { basis_id } = CliStatusSchema.parse(await t.send({ op: "status" }));
  let revision = (await read(t)).conversation_revision;
  const extra: string[] = [];
  for (let i = 0; i < 50; i++) {
    const executor = i % 2 === 0 ? "claude_code" : "external_agent";
    const common = { basis_id, expected_revision: revision };
    const q = CliChatReceiptSchema.parse(
      await t.send({
        ...common,
        op: "director.chat",
        client_message_id: createUuidV7(),
        operation_id: createUuidV7(),
        content: "第" + String(i + 1) + "次追问。"
      })
    );
    const receipt = CliReplyReceiptSchema.parse(
      await t.send({
        ...common,
        op: "director.reply",
        turn_id: q.turn_id,
        operation_id: createUuidV7(),
        content: "保留这个伏笔。",
        executor
      })
    );
    assert.equal(receipt.executor, executor);
    revision = receipt.assistant_sequence;
    extra.push(i % 2 === 0 ? "外部助手 · Claude Code" : "外部助手");
  }
  const permitted = await read(t, { limit: 100 });
  assert.equal(permitted.messages.length, 106);
  assert.ok(!permitted.messages.some((item) => item.executor === "codex"));
  await page.reload();
  const list = page.getByRole("list", { name: "对话记录（按时间排序）" });
  await button(page, "加载更早消息").waitFor();
  assert.deepEqual(await names(list), extra);
  await button(page, "加载更早消息").click();
  await list.getByText("外部助手 · Codex", { exact: true }).waitFor();
  assert.deepEqual(await names(list), [
    "外部助手 · Codex",
    "外部助手 · Codex 子代理",
    "外部助手 · Antigravity",
    "外部助手 · Antigravity",
    ...extra
  ]);
  await shot(page.locator("section").filter({ has: list }).last(), String(width) + "-paged");
  const dialog = await open(page);
  await button(page, "新增授权").click();
  await button(page, "预览旧对话").click();
  const choices = dialog.getByRole("checkbox", { name: "共享这组问答" });
  await choices.nth(4).waitFor();
  await choices.first().check();
  await button(page, "更早的问答").click();
  await choices.nth(9).waitFor();
  assert.deepEqual(
    (await dialog.locator("strong").allTextContents()).filter((v) => v.startsWith("外部助手")),
    extra.slice(-10).reverse()
  );
  assert.equal(await choices.first().isChecked(), true);
  await shot(dialog, String(width) + "-sharing");
  await button(page, "关闭").click();
}
await checkBrowsers(async (context, peer, width) => {
  const title = "河上的来信 · " + String(width);
  const request = context.request;
  const a = await author(request, title);
  const other = await author(peer.request, title, true);
  await station(other, otherQuestion);
  const begin = await station(a, sharedQuestion);
  await station(a, privateQuestion);
  const last = await station(a, "桥头的灯为何在午夜熄灭？");
  await side(request, a, last.assistant_message.id);
  const page = await context.newPage();
  const errors: string[] = [];
  page.on("pageerror", (e) => errors.push(e.name));
  const url = "/projects/" + a.project.id + "/inspiration";
  await page.goto(url);
  await page.getByText("站内 Director", { exact: true }).first().waitFor();
  await withTerminal(api, async (first) => {
    await pair(page, first.code, width);
    const grant = CliStatusSchema.parse(await first.send({ op: "status" }));
    const recent = await read(first, { limit: 1 });
    assert.ok(recent.next_cursor);
    const past = await read(first, { limit: 1, cursor: recent.next_cursor });
    assert.equal(past.next_cursor, null);
    assert.deepEqual(
      [...past.messages, ...recent.messages].map((m) => m.id),
      [begin.user_message.id, begin.assistant_message.id, last.user_message.id, last.assistant_message.id]
    );
    assert.equal(recent.conversation_revision, 6);
    const asked = CliChatReceiptSchema.parse(
      await first.send({
        op: "director.chat",
        operation_id: createUuidV7(),
        basis_id: grant.basis_id,
        expected_revision: 6,
        client_message_id: createUuidV7(),
        content: "怎么把灯与信联系起来？"
      })
    );
    const firstReply = await answer(first, "灯罩里压着旧信，火苗映出一行熟悉的笔迹。", "codex");
    assert.equal(firstReply.turn_id, asked.turn_id);
    const history = await read(first);
    assert.equal(history.messages.length, 6);
    assert.equal(history.messages.at(-1)?.source, "external_cli");
    // 关闭本页并丢弃浏览器的原会话，再用同一作者重新登录。原配对仅在原登录仍有效时可用。
    await page.close();
    await context.clearCookies();
    await login(request);
    const fresh = await context.newPage();
    fresh.on("pageerror", (e) => errors.push(e.name));
    await fresh.goto(url);
    const messages = fresh.getByRole("list", { name: "对话记录（按时间排序）" });
    await messages.getByText("外部助手 · Codex", { exact: true }).waitFor();
    assert.equal(await messages.getByText("站内 Director", { exact: true }).count(), 3);
    await compare(request, a.path, history);
    await webQuestion(fresh, a.path, grant.grant_id, first);
    const chat = fresh.locator("section").filter({ has: messages }).last();
    await shot(chat, String(width) + "-pending");
    await answer(first, "他把信翻过来，背面是十年前亲手画的桥。", "codex_subagent");
    await button(fresh, "刷新问答").click();
    await messages.getByText("外部助手 · Codex 子代理", { exact: true }).waitFor();
    const follow = await read(first);
    assert.equal(follow.conversation_revision, 10);
    assert.equal(follow.messages.length, 8);
    await compare(request, a.path, follow);
    await shot(chat, String(width) + "-answered");
    assert.equal(
      (await peer.request.get(env.web + a.path + "/director/messages?include_source=true")).status(),
      404
    );
    await open(fresh);
    await button(fresh, "收回授权").click();
    await fresh
      .getByText(/已收回/u)
      .first()
      .waitFor();
    await button(fresh, "关闭").click();
    assert.deepEqual(await first.send({ op: "director.history" }), { error_code: "cli.grant_invalid" });
    await withTerminal(api, async (second) => {
      await pair(fresh, second.code, width, true);
      assert.deepEqual(await second.send({ op: "director.history", cursor: recent.next_cursor }), {
        error_code: "request.invalid_cursor"
      });
      const cut = await read(second);
      assert.deepEqual(
        cut.messages.map((m) => m.id),
        follow.messages.slice(-2).map((m) => m.id)
      );
      await webQuestion(
        fresh,
        a.path,
        CliStatusSchema.parse(await second.send({ op: "status" })).grant_id,
        second
      );
      await answer(second, "先别解释，让守桥人把画递回去。", "antigravity");
      await compare(request, a.path, await read(second));
      await fresh.reload();
      await messages.getByText("外部助手 · Antigravity", { exact: true }).waitFor();
      await stationAdvances(fresh, second);
      await compare(request, a.path, await read(second));
      await paged(fresh, second, width);
    });
  });
  assert.deepEqual(errors, []);
  console.log(
    "双端对读通过",
    width,
    "58 组问答、五种署名、翻页、重登、待答、同键核对、同名、旁路、撤权、换助手"
  );
});
