/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：每次启动只执行一条分次命令。原授权须向服务端复核，每帧独立关闭传输。
 */

import { randomBytes } from "node:crypto";
import { cliExecutorLabel, createUuidV7, CLI_REQUEST_MS } from "@narrative-maestro/shared";
import { foregroundPrinter, explain } from "../maestro/display.ts";
import type { FailureResult } from "../maestro/transport.ts";
import type { Action, Result } from "../maestro/results.ts";

import { targets } from "./targets.ts";
import { authenticate } from "./auth.ts";
import { begin, logout, runAction, verifyExecutor, single, type Session } from "./session.ts";
import { checkScope } from "../maestro/scope.ts";
import { EntryChanged, requireCurrent } from "./files.ts";
import { sharedDevice } from "./shared-device.ts";
import {
  bookCandidates,
  bookSnapshot,
  clearRetired,
  Delegation,
  LostSession,
  selectBook
} from "./delegation.ts";
import { reserve, confirm, refused } from "./journal.ts";
import { VaultUnavailable } from "./vault.ts";
import { invocation, InvalidInput, type Invocation } from "./invocation.ts";
import type { Registration } from "./package.ts";

const interrupted: FailureResult = { error_code: "system.dependency_unavailable" };
const denied: FailureResult = { error_code: "cli.grant_invalid" };
const verify = "请在原网页核对。不要重新配对或重新提交来确认原操作。";
const localOnly = "本机已退出，写作机是否收回尚未确认。" + verify;

export async function login(registration: Registration, signal: AbortSignal, requested?: string) {
  const ref = new Delegation(registration, createUuidV7());
  const secret = randomBytes(32);
  let prepared = false;
  let ready = false;
  try {
    ref.prepare(secret, requested);
    prepared = true;
    const pair = await single(
      { registration, shared: ref.shared, signal, secret, session_id: ref.id },
      (channel) => begin(channel, "independent")
    );
    if ("error_code" in pair) return pair;
    ref.paired(pair.pending_until);
    ready = true;
    return pair;
  } finally {
    secret.fill(0);
    if (prepared && !ready) ref.forget();
  }
}

async function checkedStatus(ref: Delegation, session: Session) {
  const observed = ref.current((_local, row) => row);
  const status = await single(session, (channel) => runAction(channel, { op: "status" }));
  session.signal.throwIfAborted();
  if ("error_code" in status) {
    if (status.error_code === "cli.grant_invalid") ref.retire(observed);
    return status;
  }
  if (!("binding" in status || ("state" in status && status.state === "pending"))) throw new LostSession();
  ref.check(status);
  return status;
}

async function probe(registration: Registration, id: string, signal: AbortSignal) {
  signal.throwIfAborted();
  const ref = new Delegation(registration, id);
  const secret = ref.restore();
  try {
    const status = await checkedStatus(ref, { registration, signal, shared: true, session_id: id, secret });
    if ("error_code" in status) {
      if (status.error_code !== "cli.grant_invalid") throw Error("无法核实原授权");
      return false;
    }
    return "binding" in status;
  } finally {
    secret.fill(0);
  }
}

// 发起申请的进程可能先于网页批准退出。用原凭据逐笔核实，只有 check 接受有效绑定
// 才能建立选书索引。待批不影响同书已有授权，失联或答复矛盾则不返回不完整结果。
export async function recoverBookSessions(
  registration: Registration,
  signal: AbortSignal,
  project?: string
): Promise<string[]> {
  const { selected, pending } = bookSnapshot(registration, project);
  const ids = selected.map(({ id }) => id);
  for (const id of pending) {
    if (await probe(registration, id, signal)) ids.push(id);
  }
  signal.throwIfAborted();
  return ids;
}

export async function resolveBook(
  registration: Registration,
  scope: string,
  signal: AbortSignal
): Promise<string> {
  const ids = await recoverBookSessions(registration, signal, scope);
  return resolveSelected(registration, scope, signal, ids);
}

// 末尾重读索引只用于核对，不能向最初的集合补入中途出现的委托。
async function resolveSelected(
  registration: Registration,
  scope: string,
  signal: AbortSignal,
  ids: string[]
): Promise<string> {
  let active = ids.length === 1 ? ids[0] : undefined;
  if (ids.length > 1) {
    for (const id of ids) {
      if (!(await probe(registration, id, signal))) continue;
      if (active) throw new LostSession();
      active = id;
    }
  }
  if (!active || selectBook(registration, scope) !== active) throw new LostSession();
  return active;
}

export async function business(ref: Delegation, session: Session, action: Action): Promise<Result> {
  let status = await checkedStatus(ref, session);
  if ("error_code" in status) return status;
  if (!("binding" in status)) {
    if (action.op === "status") return ref.withStatus(status, () => status);
    console.error("委托仍等待网页确认，请先核对授权。");
    return { error_code: "cli.scope_denied" };
  }
  const scope = status.scope === "project" ? status.project_id : "catalog";
  // 已指定原委托，只复核已选冲突。这里再次发现待批会重复访问其他申请。
  if (ref.shared) {
    const ids = bookCandidates(ref.registration, scope);
    if (
      !ids.includes(ref.id) ||
      (await resolveSelected(ref.registration, scope, session.signal, ids)) !== ref.id
    )
      throw new LostSession();
  }
  if (action.op === "status") {
    ref.withStatus(status, () => undefined);
    // 本机墙钟仅能触发额外查询，不能用来认定授权有效或失效。
    if (Date.parse(status.expires_at) <= Date.now()) {
      status = await checkedStatus(ref, session);
      if ("error_code" in status) return status;
      if (!("binding" in status)) throw new LostSession();
      ref.withStatus(status, () => undefined);
    }
    return status;
  }
  if (status.scope === "catalog" && !["project.list", "project.search", "project.show"].includes(action.op))
    return { error_code: "cli.scope_denied" };
  if (status.scope === "project" && "basis_id" in action && status.basis_id !== action.basis_id)
    return { error_code: "cli.basis_changed" };
  const observed = ref.selected((_local, row) => row);
  const command = reserve(ref, action);
  if ("error_code" in command) return command;
  const result = await single(session, (channel) => runAction(channel, command));
  session.signal.throwIfAborted();
  if ("error_code" in result) {
    refused(ref, command, result);
    if (result.error_code === "cli.grant_invalid") ref.retire(observed);
    return result;
  }
  checkScope(status, result);
  // 数据和回执在途时授权可能失效，即使本机时钟尚早也必须在线核对。
  // 最后一次复核中断时，保持原号待查，绝不能提前结清或重发。
  const latest = await checkedStatus(ref, session);
  if ("error_code" in latest) return latest;
  if (!("binding" in latest)) throw new LostSession();
  checkScope(latest, result);
  if ("operation_id" in result) {
    if (!ref.shared) verifyExecutor(session, result);
    confirm(ref, result);
  } else ref.selected(() => undefined);
  return result;
}

type Selected = Extract<Invocation, { session_id: string }>;
export async function resume(
  registration: Registration,
  { session_id, command }: Selected,
  signal: AbortSignal
) {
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
        const result = await single(
          { registration, shared: ref.shared, signal, secret, session_id },
          (channel) => logout(channel, command.operation_id)
        );
        if ("error_code" in result) console.error(localOnly);
        return result;
      } catch {
        console.error(localOnly);
        return interrupted;
      }
    }
    secret = ref.restore();
    const result = await business(
      ref,
      { registration, shared: ref.shared, session_id, secret, signal },
      command
    );
    return result;
  } catch (e) {
    if (e instanceof LostSession || e instanceof EntryChanged) {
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
    const adding = args.length === 2 && args[0] === "remote" && args[1] === "add";
    if (!jsonl && (adding || (args.length === 1 && args[0] === "auth"))) {
      clearTimeout(timeout);
      if (!process.stdin.isTTY || !process.stdout.isTTY) {
        console.error("连接设置需本人在本机终端打开。");
        return 2;
      }
      return await authenticate(registration, signal, adding);
    }
    const shared = sharedDevice(registration);
    const input = await invocation(
      args,
      jsonl,
      assistant,
      process.stdin,
      process.stdin.isTTY,
      shared,
      (scope) => resolveBook(registration, scope, signal)
    );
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
      const pair = await login(registration, signal);
      if ("error_code" in pair) return await done(pair, "写作机未接受作品分享申请，请核对版本和入口。", 1);
      return await done(
        pair,
        (shared ? "此设备上的所有助手共享" : cliExecutorLabel(assistant)) +
          "\n本次作品分享码 " +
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
    if (e instanceof LostSession) return await done(denied, "无法唯一核对原授权。", 1);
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
