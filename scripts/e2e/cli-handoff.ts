/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：只交接本轮所需原件、出处、获准问答和问题，校核独立会话的两份摘要。
 */

import assert from "node:assert/strict";
import { isDeepStrictEqual } from "node:util";
import { sha256Hex } from "@narrative-maestro/core";
import type { CliStatus, CliHistory, CliContext } from "@narrative-maestro/shared";

export type SharedMessage = CliHistory["messages"][number];
export interface Approved {
  grant: CliStatus;
  chapterTitle: string;
  original: string;
  purpose: string;
  shared: readonly SharedMessage[];
}

// 只投影到本轮需要的文字。禁止把终端、授权、请求上下文或整份网页对话作为参数转交。
export function composeHandoff(
  auth: Approved,
  now: CliStatus,
  reading: CliContext,
  history: CliHistory,
  question: string
) {
  const { grant, chapterTitle, original, purpose, shared } = auth;
  const expected = grant.materials[0],
    source = reading.materials[0],
    pending = history.pending_turn;
  assert.ok(
    now.director_chat &&
      grant.director_chat &&
      now.grant_id === grant.grant_id &&
      now.project_id === grant.project_id &&
      now.chapter_id === grant.chapter_id &&
      now.title === grant.title &&
      now.basis_id === grant.basis_id &&
      reading.basis_id === grant.basis_id &&
      reading.question === purpose &&
      grant.materials.length === 1 &&
      isDeepStrictEqual(now.materials, grant.materials) &&
      isDeepStrictEqual(now.history_message_ids, grant.history_message_ids) &&
      isDeepStrictEqual(now.allow, grant.allow) &&
      expected?.kind === "draft" &&
      expected.id === grant.chapter_id &&
      reading.materials.length === 1 &&
      source?.kind === "draft" &&
      source.id === expected.id &&
      source.revision === expected.revision &&
      source.text === original,
    "请重新核对原章授权和材料，已停止交接"
  );
  // 即使两份消息列表都串入同一条旧消息，仍须与配对当时勾选的集合一致。
  const start = grant.conversation_revision;
  assert.ok(
    start !== undefined &&
      start <= history.conversation_revision &&
      isDeepStrictEqual(
        new Set(shared.filter((m) => m.sequence <= start).map((m) => m.id)),
        new Set(grant.history_message_ids)
      ) &&
      pending?.basis_id === grant.basis_id &&
      now.pending_turn_id === pending.turn_id &&
      pending.expected_revision === now.conversation_revision &&
      history.conversation_revision === now.conversation_revision &&
      pending.content === question &&
      isDeepStrictEqual(history.messages, shared),
    "问题、版本或获准历史不符，已停止交接"
  );
  const parts = [
    "作品出处 · 《" + now.title + "》 · " + chapterTitle + " · 工作稿第" + String(source.revision) + "版",
    source.text,
    ...history.messages.map((m) =>
      m.role === "user"
        ? "获准提问 · " + m.content
        : "获准回答 · " +
          (m.source === "platform"
            ? "站内 Director"
            : m.executor === "codex"
              ? "外部主助手"
              : "专职 Director 子代理") +
          " · " +
          m.content
    ),
    "本轮问题 · " + pending.content
  ];
  const packet = parts.join("\n");
  assert.ok(!/[\p{Bidi_Control}\p{Cc}]/u.test(packet.replaceAll("\n", "")), "演练材料含控制字符，已停止交接");
  return { packet, digest: sha256Hex(packet), pending };
}
export type Transfer = ReturnType<typeof composeHandoff>;

export function verifyReturn(
  original: Transfer,
  latest: Transfer,
  verification: string,
  answer: string,
  seen: Set<string>
) {
  assert.ok(isDeepStrictEqual(original, latest), "原轮已变化，不接收迟到的回答");
  const match = /^([0-9a-f]{16}) ([0-9a-f]{64}) ([0-9a-f]{64})$/u.exec(verification);
  if (!match?.[1] || seen.has(match[1]) || match[2] !== original.digest || match[3] !== sha256Hex(answer))
    throw new Error("没有新会话的对应交接和答复摘要，不能按子代理回答交回");
  seen.add(match[1]);
  return match[1];
}
