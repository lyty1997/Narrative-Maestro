/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：只列当前入口本人已核对的目标。其他安装的材料和专用身份不参与离线列举。
 */

import { readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { z } from "zod";
import { DEVICE_BYTES } from "@narrative-maestro/shared";
import { deviceAnswer, deviceRequest } from "../../packages/core/src/services/cli-device.ts";
import { checkedBytes, directory, inspect, requireCurrent } from "./files.ts";
import { stageFile } from "./install.ts";
import { knownHost } from "./ssh.ts";
import type { Registration } from "./package.ts";
import type { matchAnswer } from "./device-request.ts";

type Confirmed = ReturnType<typeof matchAnswer>;
const answerFile = "answer.json";

// 旧预设可能只有私钥及主机身份。只把成功核对的公开答复留给本人再次选择。
export function remember(match: Confirmed): void {
  if (!match.installed) throw new Error("目标还未核对");
  const file = join(directory(match.destination), answerFile);
  if (!inspect(file)) stageFile(file, Buffer.from(match.answer.raw), 0o600);
  if (!checkedBytes(file, DEVICE_BYTES).equals(Buffer.from(match.answer.raw)))
    throw new Error("已有不同登记");
}

export function alternatives(row: Registration) {
  requireCurrent(row);
  const { entry } = row;
  const root = join(dirname(dirname(row.path)), "devices");
  const options: { name: string; host: string; port: number; answer: Buffer }[] = [];
  if (!inspect(root)) return options;
  for (const id of readdirSync(directory(root)).sort()) {
    if (!z.uuid().safeParse(id).success || (entry.target?.kind === "ssh" && id === entry.target.device_id))
      continue;
    const folder = join(root, id);
    const file = join(directory(folder), answerFile);
    if (!inspect(file)) continue;
    const request = deviceRequest(checkedBytes(join(folder, "request.json"), DEVICE_BYTES));
    const [binding] = request.data.entries;
    if (
      request.data.entries.length !== 1 ||
      binding?.assistant !== entry.assistant ||
      binding.entry_id !== entry.entry_id
    )
      continue;
    const answer = checkedBytes(file, DEVICE_BYTES);
    const {
      writer_name: name,
      host,
      port,
      account,
      host_key,
      device_id
    } = deviceAnswer(answer, request).data;
    const target = { kind: "ssh" as const, name, host, port, account, host_key, device_id };
    if (
      id !== device_id ||
      !checkedBytes(join(folder, "known_hosts"), 4096).equals(Buffer.from(knownHost(target)))
    )
      throw new Error("已登记的写作机信息不一致");
    options.push({ name, host, port, answer });
  }
  requireCurrent(row);
  return options;
}

export function targets(row: Registration) {
  const { assistant, target } = row.entry;
  const items = alternatives(row).map(({ name }) => ({ name, assistant, current: false }));
  if (target)
    items.unshift({ name: target.kind === "ssh" ? target.name : "本机写作机", assistant, current: true });
  return items;
}
