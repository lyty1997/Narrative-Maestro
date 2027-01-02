/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：本人首次登录时发现写作机，核对受保护的设备答复并通过专用连接激活。
 */

import { hostname } from "node:os";
import { createInterface } from "node:readline/promises";
import { unlinkSync } from "node:fs";
import { checkedBytes, inspect, sameFile, requireCurrent } from "./files.ts";
import { dirname, join } from "node:path";
import { CLI_REQUEST_MS, DEVICE_BYTES, MachineNameSchema } from "@narrative-maestro/shared";
import { discover } from "../../packages/core/src/pairing/discovery.ts";
import { endpoint, type Endpoint } from "../../packages/core/src/pairing/endpoint.ts";
import { dial } from "../../packages/core/src/pairing/channel.ts";
import { normalizeCode, requestDevice } from "../../packages/core/src/pairing/protocol.ts";
import { readDeviceCode } from "./auth-console.ts";
import { newRequest, matchAnswer } from "./device-request.ts";
import { stageFile } from "./install.ts";
import type { Registration } from "./package.ts";
import { activate, verifyConnection } from "./wizard.ts";
import { sharedDevice } from "./shared-device.ts";

async function select(signal: AbortSignal): Promise<Endpoint | undefined> {
  console.log("请先在写作机网页点击「连接新电脑」。正在查找写作机…");
  const found = await discover(signal);
  if (found.length === 1) return found[0];
  for (const [i, { host, port }] of found.entries()) console.log(i + 1, host + ":" + String(port));
  const terminal = createInterface({ input: process.stdin, output: process.stdout, historySize: 0 });
  try {
    const value = (
      await terminal.question(
        found.length
          ? "选择编号或输入网页上的地址和端口 "
          : "未自动发现，请输入网页上的地址和端口（如 192.168.1.2:12345） ",
        { signal }
      )
    ).trim();
    if (/^[1-9]\d?$/u.test(value)) return found[Number(value) - 1];
    const match = /^([\d.]+):([1-9]\d{3,4})$/u.exec(value);
    return match ? endpoint.safeParse({ host: match[1], port: Number(match[2]) }).data : undefined;
  } finally {
    terminal.close();
  }
}
// 图形联调复用同一配对流程。正式 CLI 只使用本机终端，不增加读取管道或参数中短码的入口。
function pendingFile(row: Registration) {
  return join(dirname(dirname(row.path)), "pending-auth-" + row.entry.entry_id + ".json");
}
export function hasPendingAnswer(row: Registration) {
  return !!inspect(pendingFile(row));
}

// 与图形向导复用同一份原答复。只有本人选择“核实原申请”才能切换到待核实目标。
async function pendingChoice(row: Registration, raw: Buffer, signal: AbortSignal) {
  const { target } = matchAnswer(row, raw);
  const terminal = createInterface({ input: process.stdin, output: process.stdout, historySize: 0 });
  try {
    const answer = await terminal.question(
      "待核实的写作机为" +
        target.name +
        "（" +
        target.host +
        "）。输入 1 核实原申请，成功后切换。仅在确认原申请失效时输入 2 改用新码。其他输入取消。",
      { signal }
    );
    return answer.trim();
  } finally {
    terminal.close();
  }
}

export async function authenticate(
  row: Registration,
  parent: AbortSignal,
  replace = false,
  dialog?: { address: Endpoint; readCode(signal: AbortSignal): Promise<string> } | "recover"
): Promise<number> {
  const { target } = row.entry;
  const limit = (ms: number) => AbortSignal.any([parent, AbortSignal.timeout(ms)]);
  if (!replace && target?.kind === "ssh" && sharedDevice(row)) {
    if (hasPendingAnswer(row))
      console.log("另有待核实的配对。本次只检查当前连接。请用 remote add 核实原申请。");
    try {
      await verifyConnection(row, limit(CLI_REQUEST_MS));
      console.log(
        "已核实到" +
          target.name +
          "的设备连接。未检查账号绑定和作品权限。升级前的旧登记未绑定账号时，请本人用 remote add 重新配对。"
      );
      return 0;
    } catch {
      console.error(
        "未能核验原写作机。请检查网络和设备状态。若已移除，请本人运行 remote add 重新连接。原目标未改变。"
      );
      return 1;
    }
  }
  if (!replace && target?.kind === "ssh")
    console.log("旧设备需要本人重新配对一次才能共享连接。未完成前保留原目标。");
  if (replace && target?.kind === "ssh")
    console.log(
      "当前写作机为" +
        target.name +
        "。即使连接同一台电脑，重新配对也会新建设备登记，成功后切换目标，原作品授权不会转移。只需检查连接请按 Ctrl+C 退出，再运行 narrative-maestro auth。"
    );
  // 原答复只含公开字段。即使激活回执丢失或设备目录已经转正，也用原申请幂等核实。
  const pending = pendingFile(row);
  async function complete(raw: Buffer) {
    const before = inspect(pending);
    if (!before || !checkedBytes(pending, DEVICE_BYTES).equals(raw)) throw new Error("预登记已变更");
    const match = matchAnswer(row, raw);
    await activate(row, match, limit(CLI_REQUEST_MS));
    try {
      if (sameFile(before, inspect(pending)) && checkedBytes(pending, DEVICE_BYTES).equals(raw))
        unlinkSync(pending);
    } catch {
      console.error("原公开答复已保留。");
    }
    console.log("已连接到" + match.target.name + "。尚未分享作品。");
    return 0;
  }
  let registered = false;
  let issue = "登录中断，请核对本机安装和终端状态。";
  try {
    requireCurrent(row);
    const old = inspect(pending);
    const signal = limit(300000);
    if (old && (!replace || !dialog || dialog === "recover")) {
      registered = true;
      const raw = checkedBytes(pending, DEVICE_BYTES);
      const choice = replace && !dialog ? await pendingChoice(row, raw, signal) : "1";
      signal.throwIfAborted();
      if (!sameFile(old, inspect(pending)) || !checkedBytes(pending, DEVICE_BYTES).equals(raw))
        throw new Error("原申请已变化");
      if (choice === "1") return await complete(raw);
      if (choice !== "2") {
        console.error("已取消，原申请和目标未改变。");
        return 1;
      }
      registered = false;
    }
    if (dialog === "recover") return 1;
    const address = dialog?.address ?? (await select(signal));
    if (!address) {
      console.error("请核对写作机提供的私网地址和端口。");
      return 2;
    }
    console.log("写作机", address.host + ":" + String(address.port), "· 输入写作机上的配对码（不回显）");
    const input = await (dialog ? dialog.readCode(signal) : readDeviceCode(process.stdin, signal));
    let code;
    try {
      code = normalizeCode(input);
    } catch {
      console.error("请输入网页上的八位配对码。");
      return 2;
    }
    issue = "未连上写作机配对端口，请检查网页配对窗口、地址和防火墙。";
    const answer = await dial(address, limit(30000), (channel) => {
      issue = "未能核验配对，请检查网页配对码和有效期。";
      return requestDevice(channel, code, () => {
        issue = "无法创建本机专用身份，请检查 OpenSSH 和安装目录权限。";
        const request = newRequest(
          row,
          MachineNameSchema.safeParse(hostname()).data ?? "新电脑",
          false,
          true
        );
        issue = "没有收到可核验的登记答复，请检查写作机上的设备状态。";
        return request;
      });
    });
    issue = "无法核对或保存设备答复，请检查本机安装和写作机状态。";
    if (answer.data.host !== address.host) throw new Error("地址不符");
    const match = matchAnswer(row, Buffer.from(answer.raw));
    if (match.installed) throw new Error("已有设备");
    if (old) {
      // 只有本人明确发起 remote add 并核验了不同的新答复，才放弃旧配对的自动恢复。
      const previous = matchAnswer(row, checkedBytes(pending, DEVICE_BYTES));
      if (!sameFile(old, inspect(pending)) || previous.request.sha256 === match.request.sha256)
        throw new Error();
      const archive = join(previous.folder, "previous-auth.json");
      stageFile(archive, Buffer.from(previous.answer.raw), 0o600);
      if (
        !sameFile(old, inspect(pending)) ||
        !checkedBytes(pending, DEVICE_BYTES).equals(Buffer.from(previous.answer.raw))
      )
        throw new Error();
      unlinkSync(pending);
    }
    const raw = Buffer.from(answer.raw);
    stageFile(pending, raw, 0o600);
    registered = true;
    return await complete(raw);
  } catch {
    console.error(
      registered
        ? replace && target?.kind === "ssh"
          ? "连接核对未完成，原目标未改变。请用 remote add 核实原申请，成功后再切换。"
          : "连接核对未完成，原目标未改变。请用 auth 重试原登记。确认已失效后可用 remote add 重新连接。"
        : issue + "原目标未改变。"
    );
    return 1;
  }
}
