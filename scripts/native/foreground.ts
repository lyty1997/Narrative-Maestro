/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：新进程只为已登记入口请求一次前台配对，退出即销毁内存证明。
 */

import { randomBytes } from "node:crypto";
import { cliExecutorLabel, createUuidV7 } from "@narrative-maestro/shared";
import { print } from "../maestro/display.ts";
import { terminal } from "../maestro/terminal.ts";
import { EntryChanged } from "./files.ts";
import { begin, actions, CommandDeclined } from "./session.ts";
import type { Registration } from "./package.ts";

export async function foreground(registration: Registration, jsonl: boolean): Promise<number> {
  const { entry } = registration;
  if (!entry.target) throw new Error("未选择本机写作机");
  const controller = new AbortController();
  const session = {
    registration,
    port: entry.target.port,
    session_id: createUuidV7(),
    secret: randomBytes(32),
    signal: controller.signal
  };
  const stop = (): void => {
    controller.abort();
    process.stdin.destroy();
  };
  const idle = setTimeout(stop, 15 * 60000);
  const end = setTimeout(stop, 8 * 3600000);
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
  process.stdout.once("error", stop);
  const write = async (value: unknown, label: string): Promise<void> =>
    print(jsonl ? JSON.stringify(value) : label);
  try {
    const pair = await begin(session);
    if ("error_code" in pair) {
      await write(pair, "写作机未接受配对，请检查版本和入口。");
      return 1;
    }
    await write(
      { pair_code: pair.pair_code },
      "本次配对码：" +
        pair.pair_code +
        "\n" +
        cliExecutorLabel(entry.assistant) +
        "。仅在作品网页确认。宿主可能保留记录或将共享内容发送给模型。\n" +
        "用 status 核对范围，project list 查书，context 读稿，director history 查看问答。\n" +
        "用 director chat 提问，director reply 回答，submit 交稿，receipt 加操作号核对，exit 退出。"
    );
    return await terminal({
      jsonl,
      assistant: entry.assistant,
      signal: controller.signal,
      execute: actions(session, pair.pending_until),
      onInput: () => {
        idle.refresh();
      }
    });
  } catch (cause) {
    if (controller.signal.aborted) return 0;
    if (cause instanceof CommandDeclined) {
      await write(
        { error_code: "request.validation_failed" },
        "写作机拒绝了新版命令，请核对内容和版本。保留原操作号，勿更改署名重试。"
      );
      return 1;
    }
    if (cause instanceof EntryChanged) {
      await write(
        { error_code: "cli.grant_invalid" },
        "原入口已更改或无法核对，请在网页核对操作后重新配对。"
      );
      return 1;
    }
    await write(
      { error_code: "system.dependency_unavailable" },
      "前台连接或回执无法核实。请检查或升级写作机，按原操作号在网页核对，勿重复交回。"
    );
    return 1;
  } finally {
    clearTimeout(idle);
    clearTimeout(end);
    stop();
    session.secret.fill(0);
    process.off("SIGINT", stop);
    process.off("SIGTERM", stop);
    process.stdout.off("error", stop);
  }
}
