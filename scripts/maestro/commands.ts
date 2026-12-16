/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：逐条解析本机协作命令。工具端逐行校验，中文前台还能按原文输入多行。
 */

import {
  CliContributionRequestSchema,
  CliDirectorChatSchema,
  CliDirectorReplySchema,
  CLI_TEXT_LIMIT,
  CliOperationIdSchema,
  CliKindSchema,
  CliProjectSearchSchema,
  UuidSchema,
  createUuidV7
} from "@narrative-maestro/shared";
import { z } from "zod";
import type { FailureResult } from "./transport.ts";
import { MAX_LINE_BYTES, type InputLine } from "./input.ts";

const paging = {
  limit: z.int().positive().optional(),
  cursor: z
    .string()
    .regex(/^[A-Za-z0-9_-]{1,2048}$/u)
    .optional()
};
const Command = z.union([
  z.strictObject({ op: z.literal("director.history"), ...paging }),
  CliDirectorChatSchema.extend({ op: z.literal("director.chat"), operation_id: CliOperationIdSchema }),
  CliDirectorReplySchema.extend({
    op: z.literal("director.reply"),
    operation_id: CliOperationIdSchema,
    turn_id: UuidSchema.toLowerCase()
  }),
  z.strictObject({ op: z.literal("project.list"), ...paging }),
  z.strictObject({ op: z.literal("project.search"), q: CliProjectSearchSchema, ...paging }),
  z.strictObject({ op: z.literal("project.show"), project_id: UuidSchema.toLowerCase() }),
  z.strictObject({ op: z.enum(["status", "context", "exit"]) }),
  z.strictObject({ op: z.literal("receipt"), operation_id: CliOperationIdSchema }),
  CliContributionRequestSchema.extend({ op: z.literal("submit"), operation_id: CliOperationIdSchema })
]);
export type Command = z.infer<typeof Command>;
export interface Foreground {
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
async function paragraph(
  stream: AsyncIterator<InputLine>,
  human: Foreground
): Promise<string | FailureResult> {
  await human.print(
    "请粘贴正文。另起一行输入 /交回 完成，输入 /取消 放弃。正文里若要写这两行，请在开头多加一个 /。"
  );
  const lines: string[] = [];
  let size = 0;
  let issue: FailureResult | undefined;
  for (;;) {
    const row = await stream.next();
    if (row.done) return invalid;
    if (typeof row.value !== "string") {
      issue ??= row.value === null ? large : invalid;
      continue;
    }
    // 仅移除指令行和正文结束处的回车，原文内部的 CRLF 保持不变。
    const control = row.value.replace(/\r$/u, "");
    if (control === "/取消") return invalid;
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
      return { error_code: "cli.scope_denied" };
    }
    const answering = turn[1] === "reply";
    if ((answering && !human.dialog.pending) || (!answering && human.dialog.pending))
      return { error_code: answering ? "director.turn_superseded" : "director.turn_in_progress" };
    const content = turn[2] ?? (await paragraph(stream, human));
    if (typeof content !== "string") return content;
    return (
      Command.safeParse({
        operation_id: createUuidV7(),
        basis_id: human.basisId,
        expected_revision: human.dialog.revision,
        content,
        ...(answering
          ? { op: "director.reply", turn_id: human.dialog.pending, executor: "codex" }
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
  if (!kind.success) return invalid;
  if (!human.basisId) {
    await human.print("请先输入 status 核对作品和授权范围。");
    return invalid;
  }
  const body = match[2] ?? (await paragraph(stream, human));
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
