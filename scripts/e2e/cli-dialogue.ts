/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：按原授权实读历史和工作稿，逐轮复核独立返回证据，再向原问题写回答复和查回执。
 */

import assert from "node:assert/strict";
import { isDeepStrictEqual } from "node:util";
import {
  CliStatusSchema,
  CliChatReceiptSchema,
  CliReplyReceiptSchema,
  CliHistorySchema,
  CliContextSchema,
  type PendingQuestion
} from "@narrative-maestro/shared";
import { z } from "zod";
import type { Command } from "../maestro/commands.ts";
import type { Terminal } from "./cli-terminal.ts";
import type { Rehearsal } from "./cli-console.ts";
import {
  composeHandoff,
  verifyReturn,
  type Approved,
  type SharedMessage,
  type Transfer
} from "./cli-handoff.ts";
import { readCommand } from "./cli-writing.ts";

export interface Dialogue {
  session: Rehearsal;
  t: Terminal;
  auth: Approved;
  revision: number;
  seen: Set<string>;
}

async function command(session: Rehearsal, hint: string, op: Command["op"]) {
  for (;;) {
    await session.foreground.print(hint);
    const next = await readCommand(session);
    if (next?.op === op) return next;
  }
}

export async function selectedHistory(t: Terminal) {
  const { next_cursor, ...body } = z
    .looseObject({ next_cursor: z.string().nullable() })
    .parse(await t.send({ op: "director.history" }));
  assert.equal(next_cursor, null, "本轮演练必须拿到完整的短历史");
  return CliHistorySchema.parse(body);
}

export async function readBook(talk: Dialogue) {
  const { auth, session, t, revision } = talk;
  const { grant } = auth;
  delete session.foreground.basisId;
  delete session.foreground.dialog;
  await command(session, "输入 director history 核对本次可用的历史。", "director.history");
  const h = await selectedHistory(t);
  assert.ok(
    h.conversation_revision === revision && !h.pending_turn && isDeepStrictEqual(h.messages, auth.shared),
    "没有读到准确的获准历史"
  );
  await session.foreground.print("本次可用的完整问答共 " + String(h.messages.length / 2) + " 组。");
  const request = await command(session, "输入 context，核对作品及原文。", "context");
  const src = CliContextSchema.parse(await t.send(request));
  const m = src.materials[0];
  assert.ok(
    src.basis_id === grant.basis_id &&
      src.question === auth.purpose &&
      src.materials.length === 1 &&
      m?.kind === "draft" &&
      m.id === grant.chapter_id &&
      m.revision === grant.materials[0]?.revision &&
      m.text === auth.original,
    "授权原件不符"
  );
  await session.foreground.print(src.question + "\n" + m.text);
  session.foreground.basisId = grant.basis_id;
  session.foreground.dialog = { revision, pending: null };
}

export async function ask(talk: Dialogue, hint: string) {
  const { session, t, auth, revision } = talk;
  const input = await command(session, hint + "\n输入 director chat 加问题。", "director.chat");
  assert.ok(
    input.op === "director.chat" &&
      input.expected_revision === revision &&
      input.basis_id === auth.grant.basis_id
  );
  const r = CliChatReceiptSchema.parse(await t.send(input));
  assert.ok(
    r.operation_id === input.operation_id &&
      r.client_message_id === input.client_message_id &&
      r.content === input.content &&
      r.basis_id === input.basis_id &&
      r.project_id === auth.grant.project_id &&
      r.conversation_revision === revision
  );
  assert.ok(
    isDeepStrictEqual(await t.send({ op: "receipt", operation_id: r.operation_id }), r),
    "原问题回执不符"
  );
  return {
    turn_id: r.turn_id,
    basis_id: r.basis_id,
    client_message_id: r.client_message_id,
    content: r.content,
    expected_revision: revision
  };
}

async function current(talk: Dialogue, question: PendingQuestion) {
  const { auth, t, revision } = talk;
  const h = await selectedHistory(t);
  assert.ok(
    h.conversation_revision === revision && isDeepStrictEqual(h.pending_turn, question),
    "待答问题已变更，停止本轮"
  );
  const src = CliContextSchema.parse(await t.send({ op: "context" }));
  const now = CliStatusSchema.parse(await t.send({ op: "status" }));
  return composeHandoff(auth, now, src, h, question.content);
}

export async function review(talk: Dialogue, question: PendingQuestion) {
  await command(talk.session, "输入 director history 读取本轮待答与获准历史。", "director.history");
  const before = await current(talk, question);
  talk.session.foreground.dialog = { revision: talk.revision, pending: before.pending.turn_id };
  return before;
}

export async function prepareDelegate(talk: Dialogue, before: Transfer) {
  const fresh = await current(talk, before.pending);
  assert.ok(isDeepStrictEqual(before, fresh), "授权变化，停止委派");
  await talk.session.foreground.print(
    "交接原文开始\n" + fresh.packet + "\n交接原文结束\n本轮交接摘要 " + fresh.digest
  );
}

export async function reply(
  talk: Dialogue,
  before: Transfer,
  verification?: string,
  required: readonly string[] = []
) {
  const { session, t, auth, revision } = talk;
  const input = await command(session, "核对答复后输入 director reply 加回答。", "director.reply");
  assert.ok(
    input.op === "director.reply" &&
      input.basis_id === auth.grant.basis_id &&
      input.turn_id === before.pending.turn_id &&
      input.expected_revision === revision
  );
  const latest = await current(talk, before.pending);
  assert.ok(isDeepStrictEqual(before, latest), "停止接收变化前的回答");
  assert.ok(
    required.every((item) => input.content.includes(item)),
    "答复未承接本轮所需线索"
  );
  const executor = verification === undefined ? "codex" : "codex_subagent";
  if (verification !== undefined) verifyReturn(before, latest, verification, input.content, talk.seen);
  const r = CliReplyReceiptSchema.parse(await t.send({ ...input, executor }));
  assert.ok(
    r.operation_id === input.operation_id &&
      r.turn_id === input.turn_id &&
      r.basis_id === input.basis_id &&
      r.project_id === auth.grant.project_id &&
      r.executor === executor &&
      r.user_message_id === before.pending.client_message_id &&
      r.conversation_revision === revision + 2
  );
  assert.ok(
    isDeepStrictEqual(await t.send({ op: "receipt", operation_id: r.operation_id }), r),
    "回答回执不符"
  );
  const origin = { source: r.source, executor: r.executor };
  const pair: SharedMessage[] = [
    {
      ...origin,
      id: r.user_message_id,
      sequence: r.user_sequence,
      content: before.pending.content,
      role: "user",
      reply_to_message_id: null
    },
    {
      ...origin,
      id: r.assistant_message_id,
      sequence: r.assistant_sequence,
      content: input.content,
      role: "director",
      reply_to_message_id: r.user_message_id
    }
  ];
  const h = await selectedHistory(t);
  auth.shared = [...auth.shared, ...pair];
  assert.ok(
    !h.pending_turn &&
      h.conversation_revision === r.conversation_revision &&
      isDeepStrictEqual(h.messages, auth.shared),
    "获准对话回读不符"
  );
  talk.revision = r.conversation_revision;
  session.foreground.dialog = { revision: talk.revision, pending: null };
  await session.foreground.print("本轮两份回执、原文和问答顺序核对通过。");
  return pair;
}
