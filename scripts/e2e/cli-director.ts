/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：在隔离样书实际接续三轮，核对更换助手、未选历史及撤权迟到，不由平台启动代理。
 */

import assert from "node:assert/strict";
import { randomInt } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { createUuidV7 } from "@narrative-maestro/shared";
import type { Page } from "playwright-core";
import { authorize, checkSample, revoke } from "./cli-approval.ts";
import { author } from "./cli-author.ts";
import { api, checkBrowsers } from "./cli-browser.ts";
import { original, writingPair } from "./cli-clues.ts";
import type { Rehearsal } from "./cli-console.ts";
import {
  ask,
  prepareDelegate,
  readBook,
  reply,
  review,
  selectedHistory,
  type Dialogue
} from "./cli-dialogue.ts";
import type { SharedMessage, Transfer } from "./cli-handoff.ts";
import { chapterTitle, useSample, type SampleBook } from "./cli-manuscript.ts";
import { withTerminal, type Terminal } from "./cli-terminal.ts";
import { transcript } from "./cli-transcript.ts";

async function connect(
  page: Page,
  session: Rehearsal,
  book: SampleBook,
  t: Terminal,
  text: string,
  revision: number
) {
  await page.goto("/projects/" + book.id + "/chapters");
  const purpose = "在这部书的原对话中接着讨论。";
  const grant = await authorize(page, book, t, purpose, { chat: true, allow: [] });
  assert.ok(
    !grant.history_message_ids?.length && grant.conversation_revision === revision && !grant.pending_turn_id
  );
  const talk: Dialogue = {
    t,
    session,
    auth: { grant, chapterTitle, original: text, purpose, shared: [] },
    revision,
    seen: new Set()
  };
  await readBook(talk);
  return talk;
}

export async function privateOpening(page: Page, session: Rehearsal, book: SampleBook, text: string) {
  const messages: SharedMessage[] = [];
  await withTerminal(
    api,
    async (t) => {
      const talk = await connect(page, session, book, t, text, 0);
      const held = "私签" + String(randomInt(100000, 1000000));
      const q = await ask(talk, "先创建一组不对后续助手公开的旧问答，提问中请写入" + held + "。");
      assert.ok(q.content.includes(held));
      const first = await review(talk, q);
      messages.push(...(await reply(talk, first)));
      await revoke(page);
    },
    "isolated"
  );
  return messages;
}

async function takeover(talk: Dialogue, before: Transfer) {
  assert.ok(isDeepStrictEqual((await selectedHistory(talk.t)).pending_turn, before.pending));
  await talk.session.foreground.print(
    "已停止委派。原题仍待答，可由主助手回答或输入 exit 结束。主助手接手不计作子代理返回。"
  );
  return await reply(talk, before);
}

export async function delegated(talk: Dialogue, before: Transfer, validate: (text: string) => void) {
  await prepareDelegate(talk, before);
  const proof = await talk.session.prompt(
    "仅在确认隔离并收到答复后输入独立会话指纹、交接摘要和答复摘要，空格分隔。不能隔离时输入 停止委派。"
  );
  if (proof === "停止委派") return await takeover(talk, before);
  return await reply(talk, before, { proof, validate });
}

async function late(page: Page, talk: Dialogue) {
  const q = await ask(talk, "最后请再提一个问题，交接后会在回答入库前收回授权。");
  const before = await review(talk, q);
  await prepareDelegate(talk, before);
  if ((await talk.session.prompt("请在独立会话接到问题后输入 收回；不接收它的答复。")) !== "收回")
    throw new Error("没有收回授权");
  await revoke(page);
  // 丢弃迟到的回答。只用无作品内容的探测请求核对写入边界。
  for (const command of [
    { op: "status" },
    { op: "context" },
    { op: "director.history" },
    {
      op: "director.reply",
      operation_id: createUuidV7(),
      turn_id: q.turn_id,
      expected_revision: q.expected_revision,
      basis_id: q.basis_id,
      content: "拒收检查",
      executor: "codex_subagent"
    }
  ])
    assert.ok(
      isDeepStrictEqual(await talk.t.send(command), { error_code: "cli.grant_invalid" }),
      "已撤权，旧操作未被拒绝"
    );
  console.log("授权已收回。请丢弃迟到回答，取材、读历史和空白对照写入均被拒绝。");
}

export async function checkDirector(session: Rehearsal) {
  await checkBrowsers(
    async (context, peer) => {
      const title = "隔江听雨";
      const twin = await author(peer.request, title, true);
      await useSample(context.request, title, async (book) => {
        const page = await context.newPage();
        const errors: string[] = [];
        page.on("pageerror", (e) => errors.push(e.name));
        const [clue] = writingPair();
        const text = original(clue);
        await book.save(text);
        const initial = await book.audit();
        assert.equal(initial.messages + initial.pending + initial.results.length, 0);
        const messages = await privateOpening(page, session, book, text);
        await checkSample(book, initial, [], 2);
        await withTerminal(
          api,
          async (t) => {
            const talk = await connect(page, session, book, t, text, 2);
            assert.ok(
              isDeepStrictEqual(await t.send({ op: "project.show", project_id: twin.project.id }), {
                error_code: "cli.resource_not_found"
              })
            );
            const secret = "潮记" + String(randomInt(10000, 100000));
            const q = await ask(talk, "正式第一轮，请仅在首问给出新线索 " + secret + "。");
            assert.ok(q.content.includes(secret));
            const first = await review(talk, q);
            const decision = await session.prompt(
              "先验证不能隔离的处置。输入 停止委派，原问题保留后由主助手回答。"
            );
            if (decision !== "停止委派") throw new Error("未核对停止委派的处置");
            await checkSample(book, initial, [], 2, 1);
            messages.push(...(await takeover(talk, first)));
            await checkSample(book, initial, [], 4);
            for (const round of [2, 3]) {
              const next = await ask(
                talk,
                "第" +
                  String(round) +
                  "轮。请新建空白 Director，要求它从获准历史找出首问暗号，并在回答中原样引用暗号及工作稿物件和编号。追问请勿重写这两条线索。"
              );
              assert.ok(!next.content.includes(secret) && !next.content.includes(clue));
              messages.push(
                ...(await delegated(talk, await review(talk, next), (answer) => {
                  assert.ok(answer.includes(secret) && answer.includes(clue), "答复未承接本轮所需线索");
                }))
              );
              await checkSample(book, initial, [], messages.length);
              await book.verifyConversation(messages);
            }
            assert.equal(talk.seen.size, 2);
            await late(page, talk);
          },
          "isolated"
        );
        await transcript(page, book, messages);
        await checkSample(book, initial, [], 8, 1);
        assert.ok((await book.draft()).draft_content_temp === text);
        assert.deepEqual(errors, []);
        console.log(
          "已重登核对独立旧问答和三轮接话，8 条主消息、1 条待答。交接的实际执行方另核临时会话证据。"
        );
      });
    },
    [1440]
  );
}
