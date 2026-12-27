/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：在一次前台进程内顺序处理输入，只按本轮结果推进中文交互状态。
 */

import { cliExecutorLabel, type CliAssistant } from "@narrative-maestro/shared";
import { commands, type Foreground } from "./commands.ts";
import { lines } from "./input.ts";
import { explain } from "./display.ts";
import { uncertainWrite } from "./receipts.ts";
import type { Action, Result } from "./results.ts";

export interface Terminal {
  readonly print: Foreground["print"];
  readonly signal: AbortSignal;
  readonly jsonl: boolean;
  readonly assistant?: CliAssistant;
  readonly execute: (command: Action) => Promise<Result>;
  readonly outstanding: () => string | undefined;
  readonly onInput?: () => void;
}

function advance(human: Foreground, command: Action, result: Result): void {
  if (command.op === "director.history") {
    delete human.older;
    if ("messages" in result) {
      if (result.next_cursor) human.older = result.next_cursor;
      if (human.dialog)
        human.dialog = {
          revision: result.conversation_revision,
          pending: result.pending_turn?.turn_id ?? null
        };
    } else delete human.dialog;
  } else if (command.op === "status") {
    delete human.dialog;
    delete human.basisId;
    delete human.older;
    if ("scope" in result && result.scope === "project" && result.conversation_revision !== undefined)
      human.dialog = { revision: result.conversation_revision, pending: result.pending_turn_id ?? null };
  } else if ((command.op === "director.chat" || command.op === "director.reply") && "operation" in result)
    human.dialog = {
      revision: result.conversation_revision,
      pending: result.operation === "cli.director.chat" ? result.turn_id : null
    };
  if ((command.op === "status" || command.op === "context") && "basis_id" in result)
    human.basisId = result.basis_id;
}

export async function terminal({
  print,
  signal,
  jsonl,
  assistant,
  execute,
  outstanding,
  onInput
}: Terminal): Promise<number> {
  const human: Foreground | null = jsonl
    ? null
    : { print, ...(assistant ? { assistant, confirmReply: process.stdin.isTTY } : {}) };
  for await (const command of commands(lines(process.stdin), human)) {
    if (signal.aborted) break;
    onInput?.();
    if ("error_code" in command) {
      await print(jsonl ? JSON.stringify(command) : explain(command));
      continue;
    }
    if (command.op === "exit") {
      await print(jsonl ? '{"ok":true}' : assistant ? "已退出本次前台。授权要在网页另行收回。" : "已退出。");
      break;
    }
    if (human && !outstanding()) {
      if (command.op === "submit") await human.print("交稿编号 " + command.operation_id);
      if (command.op === "director.chat" || command.op === "director.reply")
        await human.print("对话编号 " + command.operation_id);
    }
    let result = await execute(command);
    if (human && (command.op === "project.list" || command.op === "project.search")) {
      const visited = new Set<string>();
      while ("items" in result && result.next_cursor) {
        if (visited.has(result.next_cursor)) throw new Error("书目分页重复");
        visited.add(result.next_cursor);
        await human.print(explain(result));
        result = await execute({ ...command, cursor: result.next_cursor });
      }
    }
    const original = outstanding();
    if (human && !original) advance(human, command, result);
    const label =
      "binding" in result
        ? "已授权 " +
          ("sharing" in result.binding ? "此设备上的所有助手" : cliExecutorLabel(result.binding.assistant)) +
          "。\n"
        : "";
    if (human && original && "error_code" in result) {
      const reason = uncertainWrite(result.error_code) ? "还无法确认提交结果。" : explain(result, command.op);
      await human.print(reason + "请勿重投。只核对原回执，输入 receipt " + original);
    } else await print(jsonl ? JSON.stringify(result) : label + explain(result, command.op));
    if (assistant && "error_code" in result && result.error_code === "cli.grant_invalid") return 1;
  }
  return 0;
}
