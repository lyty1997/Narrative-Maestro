/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：逐条解析本机协作命令。工具端逐行校验，中文前台还能按原文输入多行。
 */

import {
  CliCommandSchema as Command,
  type CliCommand,
  type CliAssistant,
  CLI_TEXT_LIMIT,
  CliKindSchema,
  createUuidV7
} from "@narrative-maestro/shared";
import type { FailureResult } from "./transport.ts";
import { MAX_LINE_BYTES, type InputLine } from "./input.ts";

export type Command = CliCommand;
export interface Foreground {
  readonly assistant?: CliAssistant;
  readonly confirmReply?: boolean;
  readonly print: (text: string) => Promise<void>;
  basisId?: string;
  older?: string;
  dialog?: { revision: number; pending: string | null };
}
const invalid: FailureResult = { error_code: "request.validation_failed" };
const large: FailureResult = { error_code: "request.body_too_large" };
const labels = new Map([
  ["候选稿", "draft"],
  ["讨论建议", "discussion"],
  ["审阅意见", "review_note"]
]);

// 多行模式只收正文。未确认就退出或输入结束，一律不发送。溢出后继续丢弃本段，防止正文被误解成工具指令。
async function contentInput(
  inline: string | undefined,
  stream: AsyncIterator<InputLine>,
  human: Foreground,
  rejected?: FailureResult
): Promise<string | FailureResult> {
  if (inline?.trim()) return rejected ?? inline;
  // 段首即使被拒绝，已粘贴的后续各行也仍是正文，必须读到显式结束处。
  await human.print(
    rejected
      ? "这次无法交回，已粘贴的正文不会发送。请另起一行输入 /取消 结束本段。"
      : "请粘贴正文。另起一行输入 /交回 完成，输入 /取消 放弃。正文里若要写这两行，请在开头多加一个 /。"
  );
  const lines: string[] = [];
  let size = 0;
  let issue = rejected;
  for (;;) {
    const row = await stream.next();
    if (row.done) return rejected ?? invalid;
    if (typeof row.value !== "string") {
      issue ??= row.value === null ? large : invalid;
      continue;
    }
    // 仅移除指令行和正文结束处的回车，原文内部的 CRLF 保持不变。
    const control = row.value.replace(/\r$/u, "");
    if (control === "/取消") return rejected ?? invalid;
    if (control === "/交回") return issue ?? lines.join("\n").replace(/\r$/u, "");
    if (issue) continue;
    const text = /^\/{2,}(交回|取消)$/u.test(control) ? row.value.slice(1) : row.value;
    size += Buffer.byteLength(text) + (lines.length ? 1 : 0);
    if (size > MAX_LINE_BYTES || lines.length > CLI_TEXT_LIMIT) issue = large;
    else lines.push(text);
  }
}
async function humanCommand(
  text: string,
  human: Foreground,
  stream: AsyncIterator<InputLine>
): Promise<Command | FailureResult> {
  if (text.trim() === "director history") return { op: "director.history" };
  if (text.trim() === "director history earlier") {
    if (!human.older) return { error_code: "request.invalid_cursor" };
    return { op: "director.history", cursor: human.older };
  }
  if (text.trim() === "project list") return { op: "project.list" };
  const project = /^project\s+(search|show)\s+(.+)$/u.exec(text.trim());
  if (project)
    return (
      Command.safeParse(
        project[1] === "search"
          ? { op: "project.search", q: project[2] }
          : { op: "project.show", project_id: project[2] }
      ).data ?? invalid
    );
  const turn = /^director\s+(chat|reply)(?:[ \t](.*))?$/su.exec(text);
  if (turn) {
    if (!human.basisId || !human.dialog) {
      await human.print("请在网页允许外部助手参与 Director 对话，再输入 status 核对。");
      const denied: FailureResult = { error_code: "cli.scope_denied" };
      await contentInput(turn[2], stream, human, denied);
      return denied;
    }
    const answering = turn[1] === "reply";
    const rejection: FailureResult | undefined =
      (answering && !human.dialog.pending) || (!answering && human.dialog.pending)
        ? { error_code: answering ? "director.turn_superseded" : "director.turn_in_progress" }
        : undefined;
    const content = await contentInput(turn[2], stream, human, rejection);
    if (typeof content !== "string") return content;
    let delegated = false;
    if (answering && human.assistant === "codex" && human.confirmReply) {
      await human.print(
        "核对本轮回答。主助手本人作答输入 1，已核实隔离和交接的 Codex 子代理作答输入 2，其他输入取消。"
      );
      const choice = await stream.next();
      if (choice.done || typeof choice.value !== "string" || !/^[12]\r?$/u.test(choice.value)) return invalid;
      delegated = choice.value.startsWith("2");
    }
    return (
      Command.safeParse({
        operation_id: createUuidV7(),
        basis_id: human.basisId,
        expected_revision: human.dialog.revision,
        content,
        ...(answering
          ? {
              op: "director.reply",
              turn_id: human.dialog.pending,
              executor: delegated ? "codex_subagent" : (human.assistant ?? "codex")
            }
          : { op: "director.chat", client_message_id: createUuidV7() })
      }).data ?? invalid
    );
  }
  const read = /^receipt\s+(\S+)$/u.exec(text.trim());
  if (read) return Command.safeParse({ op: "receipt", operation_id: read[1] }).data ?? invalid;
  const match = /^submit\s+(\S+)(?:[ \t](.*))?$/su.exec(text);
  if (!match) return Command.safeParse({ op: text.trim() }).data ?? invalid;
  const name = match[1] ?? "";
  const kind = CliKindSchema.safeParse(labels.get(name) ?? name);
  if (!kind.success || !human.basisId) {
    if (!human.basisId) await human.print("请先输入 status 核对作品和授权范围。");
    await contentInput(match[2], stream, human, invalid);
    return invalid;
  }
  const body = await contentInput(match[2], stream, human);
  if (typeof body !== "string") return body;
  return (
    Command.safeParse({
      op: "submit",
      kind: kind.data,
      text: body,
      basis_id: human.basisId,
      operation_id: createUuidV7()
    }).data ?? invalid
  );
}

export async function* commands(
  source: AsyncIterable<InputLine>,
  human: Foreground | null
): AsyncGenerator<Command | FailureResult> {
  const stream = source[Symbol.asyncIterator]();
  try {
    for (;;) {
      const line = await stream.next();
      if (line.done) return;
      if (typeof line.value !== "string") {
        yield line.value === null ? large : invalid;
        continue;
      }
      if (human) {
        yield await humanCommand(line.value.replace(/\r$/u, ""), human, stream);
        continue;
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(line.value);
      } catch {
        yield invalid;
        continue;
      }
      yield Command.safeParse(parsed).data ?? invalid;
    }
  } finally {
    await stream.return?.();
  }
}
