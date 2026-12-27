/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：即时写入和延后核对共用原操作条件。结果未知时只保留必要字段和原问题的摘要。
 */

import { createHash } from "node:crypto";
import {
  ERROR_HTTP_STATUS,
  type CliAssistant,
  type CliReceipt,
  type ErrorCode
} from "@narrative-maestro/shared";
import type { Command } from "./commands.ts";
import type { Action, Result } from "./results.ts";

type Write = Extract<Command, { op: "submit" | "director.chat" | "director.reply" }>;
const digest = (text: string) => createHash("sha256").update(text, "utf8").digest("hex");

export function expectedReceipt(command: Write) {
  const { operation_id, basis_id } = command;
  switch (command.op) {
    case "submit":
      return { operation_id, basis_id, op: command.op, kind: command.kind, executor: command.executor };
    case "director.chat":
      return {
        operation_id,
        basis_id,
        op: command.op,
        revision: command.expected_revision,
        message: command.client_message_id,
        contentHash: digest(command.content)
      };
    case "director.reply":
      return {
        operation_id,
        basis_id,
        op: command.op,
        revision: command.expected_revision + 2,
        turn: command.turn_id,
        executor: command.executor
      };
  }
}
export type ExpectedReceipt = ReturnType<typeof expectedReceipt>;

export function uncertainWrite(code: ErrorCode): boolean {
  return ERROR_HTTP_STATUS[code] >= 500 || code === "request.idempotency_in_progress";
}

// 两个前台均逐条执行。原请求可能已经提交，只有内容和署名均匹配的回执能解开限制。
export function guardWrites(send: (command: Action) => Promise<Result>, assistant?: CliAssistant) {
  const received = new Map<string, string>();
  let uncertain: ExpectedReceipt | undefined;
  async function run(input: Action): Promise<Result> {
    if (uncertain && (input.op !== "receipt" || input.operation_id !== uncertain.operation_id))
      return { error_code: "request.idempotency_in_progress" };
    const command =
      assistant && input.op === "submit" && input.executor === undefined
        ? { ...input, executor: assistant }
        : input;
    // 发送和解析都可能在服务端完成提交后抛错。发出前记下原号，明确被拒时才撤下。
    const writing =
      command.op === "submit" || command.op === "director.chat" || command.op === "director.reply";
    if (writing) uncertain = expectedReceipt(command);
    const result = await send(command);
    if ("error_code" in result) {
      if (writing && !uncertainWrite(result.error_code)) uncertain = undefined;
    } else if ("operation_id" in result) {
      // 即时回执已由 readResult 对照本条请求核验。
      if (command.op === "receipt" && uncertain) checkReceipt(uncertain, result);
      const checksum = digest(JSON.stringify(result));
      const original = received.get(result.operation_id);
      if (original && original !== checksum) throw new Error("原回执已更改");
      received.set(result.operation_id, checksum);
      uncertain = undefined;
    }
    return result;
  }
  return Object.assign(run, { outstanding: () => uncertain?.operation_id });
}

export function checkReceipt(expected: ExpectedReceipt, result: CliReceipt): void {
  if (result.operation_id !== expected.operation_id || result.basis_id !== expected.basis_id)
    throw new Error("回执的操作号或依据不符");
  if (expected.op === "submit") {
    if (
      !("contribution_id" in result) ||
      result.kind !== expected.kind ||
      result.executor !== expected.executor
    )
      throw new Error("回执与本次交稿不符");
    return;
  }
  if (
    !("operation" in result) ||
    result.conversation_revision !== expected.revision ||
    (expected.op === "director.chat"
      ? result.operation !== "cli.director.chat" ||
        result.client_message_id !== expected.message ||
        digest(result.content) !== expected.contentHash
      : result.operation !== "cli.director.reply" ||
        result.turn_id !== expected.turn ||
        result.executor !== expected.executor)
  )
    throw new Error("回执与本轮对话不符");
}
