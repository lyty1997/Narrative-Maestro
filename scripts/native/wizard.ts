/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：由本人核对两台设备的公开信息，测试和激活共用一条短连接，取得成功回执才切换默认目标。
 */

import { mkdirSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { hostname } from "node:os";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import {
  cliExecutorLabel,
  DeviceTestSchema,
  DeviceActivatedSchema,
  DEVICE_BYTES
} from "@narrative-maestro/shared";
import { transfer } from "../../packages/core/src/services/cli-device.ts";
import { meta } from "../maestro/results.ts";
import { alternatives, remember } from "./targets.ts";
import { apply, plan } from "./install.ts";
import { keygenProgram, matchAnswer, newRequest, privateDirectory, storedRequest } from "./device-request.ts";
import { offer, publicInput, type Ask } from "./public-files.ts";
import { checkedBytes, inspect, requireCurrent, sameFile, verifyFiles } from "./files.ts";
import { closeSsh, knownHost, testConnection, type SshConnection } from "./ssh.ts";
import type { Registration } from "./package.ts";

type Match = ReturnType<typeof matchAnswer>;
const tested = z.strictObject({ data: DeviceTestSchema, meta });
const activated = z.strictObject({ data: DeviceActivatedSchema, meta });

export async function handshake(
  match: Match,
  channel: SshConnection,
  stillCurrent: () => void,
  mode: "activate" | "verify" = "activate"
): Promise<void> {
  const { request, answer, target } = match;
  const frame = (op: "device.test" | "device.activate") =>
    JSON.stringify({
      v: 2,
      op,
      request_id: request.data.request_id,
      request_sha256: request.sha256,
      answer_sha256: answer.sha256
    });
  function reply<T>(bytes: Buffer, schema: z.ZodType<T>) {
    if (bytes.length > DEVICE_BYTES || bytes.includes(10) || bytes.includes(13))
      throw new Error("测试回执异常");
    return transfer(bytes, schema).data;
  }
  stillCurrent();
  const verified = reply(await channel.exchange(frame("device.test")), tested);
  if (verified.data.host_key !== target.host_key) throw new Error("写作机身份变化");
  stillCurrent();
  if (mode === "verify") return;
  reply(await channel.exchange(frame("device.activate")), activated);
  stillCurrent();
}

// 重复 auth 仅查已保存的原目标。即使主机名相同，也不得信任不同设备或替换后的答复。
export async function verifyConnection(row: Registration, signal: AbortSignal): Promise<void> {
  requireCurrent(row);
  const { target } = row.entry;
  if (target?.kind !== "ssh") throw new Error("没有可核验的跨机登记");
  const folder = privateDirectory(join(dirname(dirname(row.path)), "devices", target.device_id));
  const match = matchAnswer(row, checkedBytes(join(folder, "answer.json"), DEVICE_BYTES));
  if (!match.installed || !isDeepStrictEqual(match.target, target)) throw new Error("写作机登记不符");
  const channel = testConnection(folder, target, signal);
  try {
    await handshake(
      match,
      channel,
      () => {
        requireCurrent(row);
      },
      "verify"
    );
  } finally {
    await channel.close();
  }
}

export async function activate(row: Registration, match: Match, signal: AbortSignal): Promise<void> {
  const { target, folder, destination, installed, request } = match;
  const pin = join(folder, "known_hosts");
  const value = knownHost(target);
  const fresh = !inspect(pin);
  if (fresh) {
    if (installed) throw new Error("已登记的主机公钥缺失");
    writeFileSync(pin, value, { flag: "wx", mode: 0o600, flush: true });
  }
  const staged = inspect(pin);
  const check = () => {
    signal.throwIfAborted();
    requireCurrent(row);
    if (
      !staged ||
      !sameFile(staged, inspect(pin)) ||
      !checkedBytes(pin, 4096).equals(Buffer.from(value)) ||
      storedRequest(row, folder).sha256 !== request.sha256
    )
      throw new Error("核对期间登记已更改");
  };
  try {
    check();
    const channel = testConnection(folder, target, signal);
    try {
      await handshake(match, channel, check);
    } finally {
      await closeSsh(channel);
    }
    check();
    if (!installed) {
      const devices = dirname(destination);
      if (!inspect(devices)) mkdirSync(devices, { mode: 0o700 });
      privateDirectory(devices);
      if (inspect(destination)) throw new Error("已有同号登记");
      // 设备目录只在确认后转正。若最后写登记失败，原目标仍有效，导入原答复即可重试。
      renameSync(folder, destination);
    }
    const final = matchAnswer(row, Buffer.from(match.answer.raw));
    if (
      !final.installed ||
      final.request.sha256 !== request.sha256 ||
      !checkedBytes(join(destination, "known_hosts"), 4096).equals(Buffer.from(value))
    )
      throw new Error("设备文件变化");
    signal.throwIfAborted();
    remember(final);
    apply(plan(dirname(dirname(row.path)), row.package, row, { ...row.entry, target }), dirname(row.path));
  } catch (e) {
    if (
      fresh &&
      staged &&
      sameFile(staged, inspect(pin)) &&
      checkedBytes(pin, 4096).equals(Buffer.from(value))
    )
      unlinkSync(pin);
    throw e;
  }
}

export async function addComputer(row: Registration, ask: Ask, signal: AbortSignal): Promise<number> {
  let issue = "未能核对原安装，请从可信版本修复登记。";
  try {
    requireCurrent(row);
    verifyFiles(dirname(row.path), row.package);
    issue = "未找到系统 OpenSSH 客户端。Windows 请查看“设置 → 系统 → 可选功能”里的 OpenSSH 客户端。";
    keygenProgram();
    issue = "未收到完整选择，请重试。";
    console.log("连接另一台电脑 ·", cliExecutorLabel(row.entry.assistant));
    if (row.entry.target)
      console.log(
        "现有写作机",
        row.entry.target.kind === "local" ? "本机" : row.entry.target.name,
        "将保留到新连接测试成功。"
      );
    const choice = await ask(
      "1 生成连接申请    2 导入连接信息并测试    3 再次导出原申请    4 重新选择已核对的写作机"
    );
    if (choice === "1" || choice === "3") {
      let request;
      if (choice === "1") {
        const name = (await ask("请输入助手电脑显示名，按回车使用本机名称。")) || hostname();
        console.log("本机将创建一份仅供此入口使用的 SSH 凭据，私钥留在本机。");
        const decision = await ask("输入 CREATE 生成申请，其他输入取消。");
        if (decision !== "CREATE") {
          console.log("已取消。");
          return 0;
        }
        issue = "未能生成申请，请核对本机设置。";
        signal.throwIfAborted();
        request = newRequest(row, name, false);
      } else {
        issue = "无法核对这份待完成的申请。请核实原助手和本机凭据。";
        const id = z.uuid().parse(await ask("请输入生成申请时显示的申请编号。"));
        request = storedRequest(row, join(dirname(dirname(row.path)), "requests", id));
      }
      console.log("申请电脑", request.data.device_name, "申请编号", request.data.request_id);
      console.log("申请校验码 SHA-256", request.sha256);
      issue = "申请仍留在本机。请用申请编号选择再次导出，并选择新的空目录或复制。";
      await offer(ask, "request", request.data.request_id, request.raw);
      console.log(
        "请在写作机选择“允许连接”，并对照两边显示的完整校验码。拿到答复后再选择“导入连接信息并测试”。"
      );
      return 0;
    }
    if (choice !== "2" && choice !== "4") {
      console.log("已取消。");
      return 0;
    }
    issue = "无法核对答复。请确认是这台电脑和原助手的申请、主机身份及完整文件。";
    let bytes: Buffer;
    if (choice === "4") {
      const options = alternatives(row);
      if (!options.length) {
        console.log("没有其他已核对的写作机。可用原答复重新导入。");
        return 0;
      }
      for (const [index, target] of options.entries())
        console.log(index + 1, target.name, target.host, "端口", target.port);
      const number = await ask("请选择要重新测试的写作机编号，按回车取消。");
      if (!number) {
        console.log("已取消。");
        return 0;
      }
      const chosen = /^[1-9]\d*$/u.test(number) ? options[Number(number) - 1] : undefined;
      if (!chosen) throw new Error("无效编号");
      bytes = chosen.answer;
    } else {
      bytes = publicInput(await ask("请粘贴写作机提供的连接信息，或输入答复文件的绝对路径。"));
    }
    const selected = matchAnswer(row, bytes);
    console.log(
      "申请电脑",
      selected.request.data.device_name,
      "写作机",
      selected.target.name,
      selected.target.host,
      "端口",
      selected.target.port
    );
    console.log("答复校验码 SHA-256", selected.answer.sha256);
    issue = "答复校验码不符，未建立连接。";
    if (
      (await ask("请对照写作机显示的完整校验码。相同才输入写作机所示的前 12 位。")) !==
      selected.answer.sha256.slice(0, 12)
    )
      throw new Error();
    if ((await ask("输入 TEST 测试连接，成功后设为默认写作机。不会分享作品。其他输入取消。")) !== "TEST") {
      console.log("已取消。");
      return 0;
    }
    issue = "测试连接或保存未完成。请检查主机身份、协议版本、服务可用性和设备登记。可用原答复重试。";
    await activate(row, selected, signal);
    console.log(selected.target.name + "连接测试通过，尚未分享作品。");
    return 0;
  } catch {
    console.error(issue + "原写作机设置未切换。");
    return 1;
  }
}
