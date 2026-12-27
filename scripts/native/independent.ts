/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：每次启动只执行一条分次命令。原授权须向服务端复核，每帧独立关闭传输。
 */

import { randomBytes } from "node:crypto";
import { cliExecutorLabel, createUuidV7, CLI_REQUEST_MS, DEVICE_BYTES } from "@narrative-maestro/shared";
import { foregroundPrinter, explain } from "../maestro/display.ts";
import type { FailureResult } from "../maestro/transport.ts";
import type { Action, Result } from "../maestro/results.ts";
import { lines } from "../maestro/input.ts";
import { targets } from "./targets.ts";
import { addComputer } from "./wizard.ts";
import { begin, logout, runAction, verifyExecutor, single, type Session } from "./session.ts";
import { checkScope } from "./scope.ts";
import { EntryChanged, requireCurrent } from "./files.ts";
import { clearRetired, Delegation, LostSession } from "./delegation.ts";
import { follow, recover } from "./reminder-launch.ts";
import { reserve, confirm, refused } from "./journal.ts";
import { VaultUnavailable } from "./vault.ts";
import { invocation, InvalidInput, type Invocation } from "./invocation.ts";
import type { Registration } from "./package.ts";

const interrupted: FailureResult = { error_code: "system.dependency_unavailable" };
const denied: FailureResult = { error_code: "cli.grant_invalid" };
const verify = "请在原网页核对。不要重新配对或重新提交来确认原操作。";
const localOnly = "本机已退出，写作机是否收回尚未确认。" + verify;

async function login(registration: Registration, signal: AbortSignal) {
  const ref = new Delegation(registration, createUuidV7());
  const secret = randomBytes(32);
  let ready = false;
  try {
    ref.prepare(secret);
    const pair = await single({ registration, signal, secret, session_id: ref.id }, (channel) =>
      begin(channel, "independent")
    );
    if ("error_code" in pair) return pair;
    ref.paired(pair.pending_until);
    ready = true;
    return pair;
  } finally {
    secret.fill(0);
    if (!ready) ref.forget();
  }
}

async function checkedStatus(ref: Delegation, session: Session) {
  const status = await single(session, (channel) => runAction(channel, { op: "status" }));
  if ("error_code" in status) return status;
  if (!("binding" in status || ("state" in status && status.state === "pending"))) throw new LostSession();
  ref.check(status);
  return status;
}

export async function business(ref: Delegation, session: Session, action: Action): Promise<Result> {
  let status = await checkedStatus(ref, session);
  if ("error_code" in status) return status;
  if ("binding" in status) {
    await follow(ref, status.expires_at);
    // 等待提醒进程接手时，另一终端可能已退出，原截止也可能刚过。
    // 先查本机，再按需只读复核原委托，不交付等候前的旧状态。
    session.signal.throwIfAborted();
    const late = Date.parse(status.expires_at) <= Date.now();
    if (late || action.op === "status") ref.current(() => undefined);
    if (late) {
      status = await checkedStatus(ref, session);
      if ("error_code" in status) return status;
    }
  }
  if (action.op === "status") return status;
  if (!("binding" in status)) {
    console.error("委托仍等待网页确认，请先核对授权。");
    return { error_code: "cli.scope_denied" };
  }
  if (status.scope === "catalog" && !["project.list", "project.search", "project.show"].includes(action.op))
    return { error_code: "cli.scope_denied" };
  if (status.scope === "project" && "basis_id" in action && status.basis_id !== action.basis_id)
    return { error_code: "cli.basis_changed" };
  const command = reserve(ref, action);
  if ("error_code" in command) return command;
  const result = await single(session, (channel) => runAction(channel, command));
  if ("error_code" in result) {
    refused(ref, command, result);
    return result;
  }
  checkScope(status, result);
  if ("operation_id" in result) {
    verifyExecutor(session, result);
    confirm(ref, result);
  } else ref.current(() => undefined);
  // 回执或正文在途期间可能越过最后确认的截止点。不重读原件、不重发写入。
  // 仅当写作机确认本人已延续同一份委托和范围，才交付已有结果。
  if (Date.parse(status.expires_at) <= Date.now()) {
    const latest = await checkedStatus(ref, session);
    if ("error_code" in latest) return latest;
    if (!("binding" in latest)) throw new LostSession();
  }
  return result;
}

type Selected = Extract<Invocation, { session_id: string }>;
async function resume(registration: Registration, { session_id, command }: Selected, signal: AbortSignal) {
  const ref = new Delegation(registration, session_id);
  let secret: Buffer | undefined;
  try {
    if (command.op === "auth.logout") {
      // 不等待网络。即使恢复凭据失败，也先封住本机入口并尝试清理。
      try {
        secret = ref.restore();
      } finally {
        ref.forget();
      }
      try {
        const result = await single({ registration, signal, secret, session_id }, (channel) =>
          logout(channel, command.operation_id)
        );
        if ("error_code" in result) console.error(localOnly);
        return result;
      } catch {
        console.error(localOnly);
        return interrupted;
      }
    }
    secret = ref.restore();
    const result = await business(ref, { registration, session_id, secret, signal }, command);
    if ("error_code" in result && result.error_code === "cli.grant_invalid") throw new LostSession();
    return result;
  } catch (e) {
    if (e instanceof LostSession || e instanceof EntryChanged) {
      ref.forget();
      console.error("原委托已失效或已更换入口。" + verify);
      return denied;
    }
    throw e;
  } finally {
    secret?.fill(0);
  }
}

export async function independent(
  registration: Registration,
  args: string[],
  jsonl: boolean
): Promise<number> {
  const controller = new AbortController();
  const { signal } = controller;
  const stop = () => {
    controller.abort();
    process.stdin.destroy();
  };
  const { print } = foregroundPrinter(signal, stop);
  const done = async (value: unknown, label: string, code = 0): Promise<number> => {
    if (signal.aborted) return 1;
    try {
      await print(jsonl ? JSON.stringify(value) : label);
      return code;
    } catch {
      // 输出可能只交付了一部分，不能再向同一管道补写第二个结果。
      return 1;
    }
  };
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
  const timeout = setTimeout(stop, CLI_REQUEST_MS);
  let writing = false;
  try {
    const { assistant, target } = registration.entry;
    if (!jsonl && args.length === 2 && args[0] === "remote" && args[1] === "add") {
      clearTimeout(timeout);
      if (!process.stdin.isTTY || !process.stdout.isTTY) {
        console.error("连接设置需本人在本机终端打开，请不要通过助手转交申请和答复。");
        return 2;
      }
      const source = lines(process.stdin);
      return await addComputer(
        registration,
        async (prompt) => {
          console.log(prompt);
          const next = await source.next();
          if (next.done || typeof next.value !== "string" || next.value.length > DEVICE_BYTES + 1)
            throw new InvalidInput();
          signal.throwIfAborted();
          return next.value.replace(/\r$/u, "");
        },
        signal
      );
    }
    const input = await invocation(args, jsonl, assistant, process.stdin, process.stdin.isTTY);
    clearTimeout(timeout);
    signal.throwIfAborted();
    requireCurrent(registration);
    if ("op" in input && input.op === "remote.list") {
      const items = targets(registration);
      return await done(
        { items },
        items
          .map(
            ({ name, current }) => cliExecutorLabel(assistant) + " · " + name + (current ? "（当前）" : "")
          )
          .join("\n") || "尚未指定写作机。"
      );
    }
    if (!target) return await done(denied, "尚未指定写作机，请先核对连接设置。", 2);
    // 退出不依赖其他委托是否仍能清理。优先封住本人指定的这一份。
    if (!("command" in input) || input.command.op !== "auth.logout") clearRetired(registration);
    if ("op" in input) {
      console.error("仅授权必要内容，助手宿主可能保留记录或将输入发送给模型。");
      await recover(registration, signal);
      const pair = await login(registration, signal);
      if ("error_code" in pair) return await done(pair, "写作机未接受配对，请核对版本和入口。", 1);
      return await done(
        pair,
        cliExecutorLabel(assistant) +
          "\n本次配对码 " +
          pair.pair_code +
          "\n本次委托编号 " +
          pair.session_id +
          "\n请在写作机网页核对并确认。"
      );
    }
    const { op } = input.command;
    writing = op === "submit" || op === "director.chat" || op === "director.reply";
    const result = await resume(registration, input, signal);
    if ("ended" in result) return await done(result, "本机已退出，写作机已收回本次授权。");
    const failed = "error_code" in result;
    const label = op === "auth.logout" ? localOnly : explain(result, op, "independent");
    return await done(result, label, failed ? 1 : 0);
  } catch (e) {
    if (signal.aborted) return 1;
    if (e instanceof InvalidInput)
      return await done(
        { error_code: e.large ? "request.body_too_large" : "request.validation_failed" },
        "请核对命令、原委托编号和标准输入中的单个对象。正文只能走标准输入。",
        2
      );
    if (e instanceof VaultUnavailable) {
      const notice = "本机系统安全存储不可用，凭据清理未核实。仅可显式使用 connect 前台模式。" + verify;
      console.error(notice, e.message);
      return await done(interrupted, notice, 1);
    }
    const message = writing
      ? "写入结果未知。请用原委托和操作号查回执。失去原委托时，" + verify
      : "未能核实本机记录或写作机响应。" + verify;
    console.error(message);
    return await done(interrupted, message, 1);
  } finally {
    clearTimeout(timeout);
    stop();
    process.off("SIGINT", stop);
    process.off("SIGTERM", stop);
  }
}
