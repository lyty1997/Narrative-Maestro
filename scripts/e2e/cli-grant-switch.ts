/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：同书两个登录同时交接，核对失去的回执、旧客户端和作者保留的内容。
 */

import assert from "node:assert/strict";
import { join } from "node:path";
import {
  CliGrantRequestSchema,
  CliGrantSchema,
  createUuidV7 as uuid,
  CliChatReceiptSchema,
  CliContributionReceiptSchema,
  CliReplyReceiptSchema,
  type CliAssistant
} from "@narrative-maestro/shared";
import type { BrowserContext, Page, Request } from "playwright-core";
import { z } from "zod";
import { button } from "./chapter-fixture.ts";
import { api, env, open } from "./cli-browser.ts";
import { author, login } from "./cli-author.ts";
import { pending } from "./cli-registration.ts";
import { withTerminal } from "./cli-terminal.ts";

const text = "在远处添一盏渔火。";
const answer = "桥下那艘船属于旧友。";
const question = "怎么写一段久别重逢？";
const created = z.object({ data: CliGrantSchema });
const invalid = { error_code: "cli.grant_invalid" };

async function prepare(page: Page, id: string, assistant: CliAssistant, name: string) {
  const tool = await pending(assistant);
  await page.goto("/projects/" + id + "/inspiration");
  const dialog = await open(page);
  const first = assistant === "codex";
  if (!first) await button(page, "新增授权").click();
  await dialog.getByLabel("作品分享码").fill(tool.code);
  await dialog.getByLabel("想请助手做什么").fill(question);
  await dialog.getByRole("checkbox", { name: "让外部助手接着聊" }).check();
  if (first) await dialog.getByRole("checkbox", { name: "讨论建议" }).check();
  await button(page, "核对授权").click();
  await dialog.getByText("外部助手 · " + name + " · 本机", { exact: true }).waitFor();
  await dialog.getByText(question, { exact: true }).waitFor();
  await dialog
    .getByText(first ? "助手可以提交讨论建议，不会直接改动你的原稿。" : "助手可以回复消息，不能另外交稿。", {
      exact: true
    })
    .waitFor();
  const verifyOld = async (old: string) => {
    await dialog.getByText("当前授权给外部助手 · " + old + " · 本机", { exact: true }).waitFor();
    await dialog
      .getByText("交给 " + name + " 后，" + old + " 将无法继续读取或交稿。之前收到的内容会保留。", {
        exact: true
      })
      .waitFor();
    assert.equal(await button(page, "确认授权").count(), 0);
    assert.ok(await dialog.evaluate((el) => el.scrollWidth <= el.clientWidth + 1));
  };
  if (!first) await verifyOld("Codex");
  const confirm = button(page, first ? "确认授权" : "交给 " + name);
  const path = "/api/v1/projects/" + id + "/cli-grants";
  const creating = (r: Request) => r.method() === "POST" && new URL(r.url()).pathname === path;
  const keys: string[] = [];
  page.on("request", (r) => {
    if (creating(r)) keys.push(r.headers()["idempotency-key"] ?? "");
  });
  const grant = async (expected: string | null) => {
    const [res] = await Promise.all([page.waitForResponse((r) => creating(r.request())), confirm.click()]);
    const body = CliGrantRequestSchema.parse(res.request().postDataJSON());
    assert.equal(body.expected_grant_id, expected);
    assert.equal(body.director_chat, true);
    assert.deepEqual(body.allow, first ? ["discussion"] : []);
    assert.equal(body.history_message_ids, undefined);
    return res;
  };
  return { tool, page, dialog, grant, confirm, keys, verifyOld, name };
}

async function record(tool: Awaited<ReturnType<typeof pending>>) {
  const old = await tool.send({ op: "status" });
  assert.ok("scope" in old && old.scope === "project");
  const basis_id = old.basis_id;
  const submit = {
    op: "submit",
    basis_id,
    executor: "codex",
    operation_id: uuid(),
    kind: "discussion",
    text
  } as const;
  CliContributionReceiptSchema.parse(await tool.send(submit));
  const ask = async (expected_revision: number, content: string) =>
    CliChatReceiptSchema.parse(
      await tool.send({
        op: "director.chat",
        operation_id: uuid(),
        client_message_id: uuid(),
        basis_id,
        expected_revision,
        content
      })
    );
  const turn = await ask(0, "桥下是谁？");
  CliReplyReceiptSchema.parse(
    await tool.send({
      op: "director.reply",
      basis_id,
      operation_id: uuid(),
      expected_revision: 0,
      turn_id: turn.turn_id,
      executor: "codex_subagent",
      content: answer
    })
  );
  await ask(2, "先留个问题");
  return { old, submit };
}

async function switchBook(context: BrowserContext, other: BrowserContext, width: number, shots: string) {
  const { project, path, headers } = await author(context.request, "换一位助手 · " + String(width));
  const errors: string[] = [];
  for (const c of [context, other]) c.on("weberror", (e) => errors.push(e.error().name));
  const original = await prepare(await context.newPage(), project.id, "codex", "Codex");
  const url = env.web + path + "/cli-grants";
  // 浏览器错过首次成功响应。先保留原确认页，等其他窗口完成交接再重试原键。
  let initial = "";
  await original.page.route(
    url,
    async (route) => {
      const reply = await route.fetch();
      assert.equal(reply.status(), 201);
      assert.equal(CliGrantRequestSchema.parse(route.request().postDataJSON()).expected_grant_id, null);
      initial = created.parse(await reply.json()).data.grant_id;
      await route.abort("connectionclosed");
    },
    { times: 1 }
  );
  await original.confirm.click();
  await original.dialog.getByText(/还不能确定授权是否已更新/u).waitFor();
  const { old, submit } = await record(original.tool);
  assert.equal(old.grant_id, initial);
  await withTerminal(
    api,
    async (legacy) => {
      const res = await context.request.post(url, {
        data: { pair_code: legacy.code, question, materials: [], allow: [] },
        headers: { ...headers, "Idempotency-Key": "cli.grant.create:" + uuid() }
      });
      assert.equal(res.status(), 409);
      z.object({ error_code: z.literal("cli.handoff_changed") }).parse(await res.json());
      assert.deepEqual(await legacy.send({ op: "status" }), invalid);
    },
    "isolated"
  );
  await login(other.request);
  const [a, b] = await Promise.all([
    prepare(await context.newPage(), project.id, "antigravity", "Antigravity"),
    prepare(await other.newPage(), project.id, "claude_code", "Claude Code")
  ]);
  const shot = async (review: typeof a, phase: string) => {
    await review.dialog.screenshot({
      path: join(shots, String(width) + "-grant-" + phase + ".png"),
      animations: "disabled",
      mask: [review.dialog.getByText(/^作品分享码 /u)]
    });
  };
  await shot(a, "review");
  const [ra, rb] = await Promise.all([a.grant(initial), b.grant(initial)]);
  assert.deepEqual([ra.status(), rb.status()].sort(), [201, 409]);
  const [winner, loser] = ra.status() === 201 ? ([a, b] as const) : ([b, a] as const);
  const won = created.parse(await (ra.status() === 201 ? ra : rb).json()).data;
  const alert = loser.dialog.getByText("这本书的授权已变化，请重新核对。", { exact: true });
  await alert.waitFor();
  await loser.verifyOld(winner.name);
  await loser.confirm.waitFor();
  await shot(loser, "conflict");
  const [box, notice, action] = await Promise.all([
    loser.dialog.boundingBox(),
    alert.boundingBox(),
    loser.confirm.boundingBox()
  ]);
  assert.ok(
    box &&
      notice &&
      action &&
      notice.y >= box.y &&
      notice.y + notice.height <= Math.min(box.y + box.height, action.y),
    "确认交接前应在首屏看到授权变化"
  );
  await loser.confirm.scrollIntoViewIfNeeded();
  await shot(loser, "confirm");
  assert.equal(loser.keys.length, 1);
  const waiting = await loser.tool.send({ op: "status" });
  assert.ok("state" in waiting && waiting.state === "pending");
  assert.deepEqual(await original.tool.send({ ...submit, operation_id: uuid() }), invalid);
  assert.deepEqual(await original.tool.status(), invalid);

  const replay = await original.grant(null);
  assert.equal(replay.status(), 201);
  assert.equal(created.parse(await replay.json()).data.grant_id, initial);
  assert.ok(original.keys[0] && original.keys.length === 2 && original.keys[0] === original.keys[1]);
  const current = await winner.tool.send({ op: "status" });
  assert.ok("scope" in current && current.scope === "project" && current.grant_id === won.grant_id);
  assert.deepEqual(await original.tool.status(), invalid);
  await original.dialog
    .getByRole("article")
    .filter({ has: button(original.page, "收回授权") })
    .getByText("外部助手 · " + winner.name + " · 本机", { exact: true })
    .waitFor();
  const final = await loser.grant(won.grant_id);
  assert.equal(final.status(), 201);
  const issued = created.parse(await final.json()).data;
  assert.ok(loser.keys[1] && loser.keys[0] && loser.keys[1] !== loser.keys[0]);
  assert.deepEqual(await winner.tool.status(), invalid);
  assert.deepEqual(await loser.tool.send({ op: "director.history" }), {
    messages: [],
    pending_turn: null,
    conversation_revision: 2,
    next_cursor: null
  });
  assert.deepEqual(await loser.tool.send({ op: "receipt", operation_id: submit.operation_id }), {
    error_code: "cli.resource_not_found"
  });

  const page = loser.page;
  await button(page, "外部助手的建议").click();
  await loser.dialog.getByRole("button", { name: /讨论建议.*Codex/u }).click();
  await loser.dialog.getByText(text, { exact: true }).waitFor();
  await button(page, "关闭").click();
  await page.reload();
  await page.getByText(answer, { exact: true }).waitFor();
  const targets = page.getByLabel("提问对象").locator("option");
  await targets.nth(1).waitFor({ state: "attached" });
  assert.equal(await targets.count(), 2);
  assert.equal(await targets.nth(1).getAttribute("value"), issued.grant_id);
  await open(page);
  await button(page, "收回授权").click();
  await button(page, "收回授权").waitFor({ state: "hidden" });
  assert.deepEqual(await loser.tool.status(), invalid);
  assert.deepEqual(errors, []);
  console.log(
    "两次登录交接通过",
    width,
    "旧版未替换，双窗 201 和 409，原键只回旧结果，手动再确认生效，作者保留建议和回答，新助手读不到旧问答及回执。"
  );
}
export async function verifyGrantSwitch(context: BrowserContext, width: number, shots: string) {
  const browser = context.browser();
  assert.ok(browser);
  const other = await browser.newContext({
    baseURL: env.web,
    locale: "zh-CN",
    viewport: { width, height: width === 390 ? 844 : 960 }
  });
  try {
    other.setDefaultTimeout(20000);
    await switchBook(context, other, width, shots);
  } finally {
    await other.close();
  }
}
