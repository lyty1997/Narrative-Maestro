/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：即时写入和延后核对共用原操作条件。结果未知时只保留必要字段和原问题的摘要。
 */

import { createHash } from "node:crypto";
import type { CliReceipt } from "@narrative-maestro/shared";
import type { Command } from "./commands.ts";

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
