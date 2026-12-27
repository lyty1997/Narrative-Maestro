/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：新进程只为已登记入口请求一次前台配对，退出即销毁内存证明。
 */

import { randomBytes } from "node:crypto";
import { cliExecutorLabel, createUuidV7, CLI_IDLE_MS, CLI_LIFETIME_MS } from "@narrative-maestro/shared";
import { foregroundPrinter } from "../maestro/display.ts";
import { terminal } from "../maestro/terminal.ts";
import { EntryChanged } from "./files.ts";
import { closeSsh, connectSsh, type SshConnection } from "./ssh.ts";
import { begin, actions, CommandDeclined } from "./session.ts";
import { foregroundChecks } from "./reminder-foreground.ts";
import { recover } from "./reminder-launch.ts";
import type { Registration } from "./package.ts";

export async function foreground(registration: Registration, jsonl: boolean): Promise<number> {
  const { entry } = registration;
  if (!entry.target) throw new Error("未选择写作机");
  const controller = new AbortController();
  const credentials = {
    registration,
    session_id: createUuidV7(),
    secret: randomBytes(32),
    signal: controller.signal
  };
  let ssh: SshConnection | undefined;
  let reminders: ReturnType<typeof foregroundChecks> | undefined;
  const state = { disconnected: false, writing: false };
  const stop = (): void => {
    controller.abort();
    process.stdin.destroy();
  };
  const output = foregroundPrinter(controller.signal, stop);
  const { print } = output;
  const idle = setTimeout(stop, CLI_IDLE_MS);
  const end = setTimeout(stop, CLI_LIFETIME_MS);
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
  const write = async (value: unknown, label: string): Promise<void> =>
    print(jsonl ? JSON.stringify(value) : label);
  try {
    await recover(registration, controller.signal);
    if (entry.target.kind === "ssh")
      ssh = connectSsh(registration, controller.signal, () => {
        state.disconnected = true;
        process.stdin.destroy();
      });
    const session = { ...credentials, ...(ssh && { ssh }) };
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
    const run = actions(session, pair.pending_until);
    if (process.platform === "win32" && ssh) reminders = foregroundChecks(session);
    const result = await terminal({
      print,
      jsonl,
      assistant: entry.assistant,
      outstanding: run.outstanding,
      signal: controller.signal,
      execute: async (command) => {
        state.writing =
          command.op === "submit" || command.op === "director.chat" || command.op === "director.reply";
        const reply = reminders ? await reminders.run(() => run(command)) : await run(command);
        state.writing = false;
        return reply;
      },
      onInput: () => {
        idle.refresh();
      }
    });
    if (output.failed) return 1;
    if (state.disconnected && !result) throw new Error("连接已经断开");
    return result;
  } catch (cause) {
    if (controller.signal.aborted) {
      if (!state.writing) return output.failed ? 1 : 0;
      console.error("写入结果未知，请在原网页按操作号核对，勿重复提交。");
      return 1;
    }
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
    if (entry.target.kind === "ssh") {
      console.error(
        state.writing
          ? "写入结果未知，请在原网页按操作号核对，勿重复提交。"
          : "连接中断。请核对系统 OpenSSH、设备登记和写作机指纹，再重新配对。"
      );
    }
    await write(
      { error_code: "system.dependency_unavailable" },
      "前台连接或回执无法核实。请检查或升级写作机，按原操作号在网页核对，勿重复交回。"
    );
    return 1;
  } finally {
    clearTimeout(idle);
    clearTimeout(end);
    const finished = ssh && closeSsh(ssh);
    stop();
    const closed = await Promise.allSettled([finished, reminders?.close()]);
    credentials.secret.fill(0);
    process.off("SIGINT", stop);
    process.off("SIGTERM", stop);
    if (closed.some((result) => result.status === "rejected")) console.error("前台连接或提醒的退出未核实。");
  }
}
