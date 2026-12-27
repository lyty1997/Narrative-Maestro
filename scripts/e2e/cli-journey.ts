/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：同一原书从标题检索到跨端追问、换助手续聊及按两版原文实际交稿的受控验收。
 */

import assert from "node:assert/strict";
import { randomInt } from "node:crypto";
import type { Page } from "playwright-core";
import { authorize, checkSample, viewProducts, type Product } from "./cli-approval.ts";
import { author } from "./cli-author.ts";
import { api, checkBrowsers } from "./cli-browser.ts";
import { newAnswer, original, sameQuestion, task, writingPair, type LastRound } from "./cli-clues.ts";
import type { Rehearsal } from "./cli-console.ts";
import { ask, readBook, reply, review, type Dialogue } from "./cli-dialogue.ts";
import { delegated, privateOpening } from "./cli-director.ts";
import type { SharedMessage, Transfer } from "./cli-handoff.ts";
import { chapterTitle, useSample, type SampleBook } from "./cli-manuscript.ts";
import { askOnPage, findSample, withdraw } from "./cli-selection.ts";
import { withTerminal } from "./cli-terminal.ts";
import { transcript } from "./cli-transcript.ts";
import { takeWriting } from "./cli-writing.ts";

interface Exchange {
  messages: SharedMessage[];
  seen: Set<string>;
  grants: Set<string>;
  bases: Set<string>;
}

async function paired(
  page: Page,
  book: SampleBook,
  session: Rehearsal,
  record: Exchange,
  clue: string,
  history: SharedMessage[],
  work: (talk: Dialogue) => Promise<Product[]>
) {
  const initial = await book.audit();
  assert.equal(initial.messages, record.messages.length);
  assert.equal(initial.pending, 0);
  const products: Product[] = [];
  await page.goto("/projects/" + book.id + "/chapters");
  await withTerminal(
    api,
    async (t) => {
      const grant = await authorize(page, book, t, task, {
        chat: true,
        allow: history.length ? ["draft", "review_note"] : [],
        history
      });
      assert.ok(!grant.pending_turn_id && grant.conversation_revision === initial.messages);
      assert.ok(!record.grants.has(grant.grant_id) && !record.bases.has(grant.basis_id));
      record.grants.add(grant.grant_id);
      record.bases.add(grant.basis_id);
      const talk: Dialogue = {
        session,
        t,
        auth: { grant, chapterTitle, original: original(clue), purpose: task, shared: history },
        revision: initial.messages,
        seen: record.seen
      };
      await readBook(talk);
      products.push(...(await work(talk)));
      assert.equal(talk.revision, record.messages.length);
      await checkSample(book, initial, products, talk.revision);
      await withdraw(page, talk, products);
    },
    "isolated"
  );
  await transcript(page, book, record.messages);
  if (products.length > 0) await viewProducts(page, book, products, task);
  await checkSample(book, initial, products, record.messages.length);
  assert.ok((await book.draft()).draft_content_temp === original(clue), "原工作稿发生变化");
  console.log(
    "已收回并退出，重登核对原书 " +
      String(record.messages.length) +
      " 条消息，本次交回 " +
      String(products.length) +
      " 份。"
  );
  return products;
}

interface Contrast {
  packet: string;
  revision: number;
  clue: string;
  answer: string;
}

async function receive(talk: Dialogue, before: Transfer, clue: string, secret: string, prior?: Contrast) {
  const revision = talk.auth.grant.materials[0]?.revision;
  assert.ok(revision);
  const current = { packet: before.packet, revision, clue };
  if (prior) {
    assert.ok(sameQuestion(prior, current), "除了授权稿件中的物件和版本，交接内容还有变化");
    assert.ok(
      !newAnswer(prior.answer, clue, prior) &&
        !newAnswer(prior.answer.replaceAll(prior.clue, clue), clue, prior),
      "照搬旧回答竟通过核对"
    );
    console.log("两次交接只变更工作稿物件及版本，固定回答和仅换物件的对照均被拒绝。");
  }
  const pair = await delegated(talk, before, (text) => {
    assert.ok(
      text.includes(secret) && newAnswer(text, clue, prior),
      "回答未承接首问和本次工作稿，或照搬旧答案"
    );
  });
  const answer = pair[1];
  assert.ok(answer?.executor === "codex_subagent", "仅主助手接手，未完成本轮委派核实");
  return { pair, source: { ...current, answer: answer.content } };
}

async function journey(page: Page, book: SampleBook, session: Rehearsal) {
  const [a, b] = writingPair();
  const secret = "渡字" + String(randomInt(10000, 100000));
  await book.save(original(a));
  const initial = await book.audit();
  assert.equal(initial.messages + initial.pending + initial.results.length, 0);
  const held = await privateOpening(page, session, book, original(a));
  await checkSample(book, initial, [], 2);
  const record: Exchange = { messages: held, seen: new Set(), grants: new Set(), bases: new Set() };
  const { messages } = record;
  let first: Contrast | undefined;
  let question = "";
  await paired(page, book, session, record, a, [], async (talk) => {
    const q = await ask(
      talk,
      "第一问请给出本次暗号 " + secret + "，先和主助手商量，不在这次问答中点出物件。"
    );
    assert.ok(q.content.includes(secret));
    const pair = await reply(talk, await review(talk, q));
    assert.ok(pair.every((m) => !m.content.includes(a) && !m.content.includes(b)));
    messages.push(...pair);
    question = await session.prompt(
      "请直接输入一行要在网页追问的话，要求接续首问，原样提及暗号与工作稿完整物件及带引号编号。不直接写出线索。"
    );
    assert.ok(question && ![secret, a, b].some((c) => question.includes(c)));
    const pending = await askOnPage(page, book, talk, question);
    const answer = await receive(talk, await review(talk, pending), a, secret);
    messages.push(...answer.pair);
    first = answer.source;
    return [];
  });
  assert.ok(first && messages.length === 6);
  console.log("换助手重新配对，网页仅勾选刚才两组问答。");
  const products = await paired(page, book, session, record, a, messages.slice(2), async (talk) => {
    const q = await ask(talk, "请追问刚才的回答，要求原样提及暗号和完整物件及带引号编号，不直接写出线索。");
    assert.ok(!q.content.includes(a) && !q.content.includes(secret));
    const next = await receive(talk, await review(talk, q), a, secret);
    messages.push(...next.pair);
    return takeWriting(session, talk.t, talk.auth.grant, a);
  });
  const prior: LastRound = {
    clue: a,
    answers: products.map((p) => ({ kind: p.receipt.kind, text: p.text }))
  };
  await checkSample(book, initial, products, 8);
  const changed = await book.save(original(b));
  const revised = await book.audit();
  await checkSample(book, { ...initial, chapter: revised.chapter }, products, 8);
  assert.equal(changed, first.revision + 1);
  console.log("只改一件物品。重新授权时只勾选首问，网页重提原问题。");
  const second = await paired(page, book, session, record, b, messages.slice(2, 4), async (talk) => {
    const pending = await askOnPage(page, book, talk, question);
    const last = await receive(talk, await review(talk, pending), b, secret, first);
    messages.push(...last.pair);
    return takeWriting(session, talk.t, talk.auth.grant, b, prior);
  });
  assert.equal(record.seen.size, 3);
  assert.equal(messages.length, 10);
  assert.equal(new Set([...products, ...second].map((p) => p.receipt.operation_id)).size, 4);
  assert.equal(new Set([...products, ...second].map((p) => p.receipt.contribution_id)).size, 4);
  await viewProducts(page, book, products, task, true);
  await checkSample(book, revised, second, 10);
  await book.verifyConversation(messages);
}

export async function checkJourney(session: Rehearsal) {
  await checkBrowsers(
    async (context, peer) => {
      const title = "江心旧事";
      const twin = await author(peer.request, title, true);
      await useSample(context.request, title, async (book) => {
        const page = await context.newPage();
        const errors: string[] = [];
        page.on("pageerror", (e) => errors.push(e.name));
        await findSample(page, session, title, book, twin.project.id);
        await journey(page, book, session);
        assert.deepEqual(errors, []);
        console.log("同名书隔离、跨端接话、两版写作和旧稿提示均已校对。平台用量、预留和正式审核均为零。");
      });
    },
    [1440]
  );
}
