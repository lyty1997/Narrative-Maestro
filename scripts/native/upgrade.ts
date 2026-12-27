/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：只检查本人列出的旧安装，分别核对目标、技能归属和未明写入，禁止跨根合并。
 */

import { readdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { cliExecutorLabel } from "@narrative-maestro/shared";
import { directory, inspect, readRegistration } from "./files.ts";
import { migrationPreview } from "./install.ts";
import { skillTargets, skillView } from "./skill-choice.ts";
import { skillState } from "./skill-files.ts";
import type { Registration } from "./package.ts";
import type { Ask } from "./public-files.ts";

export function describeRoot(root: string, row: Registration, home = homedir()): string[] {
  const { operations, sessions } = migrationPreview(row);
  const { target, assistant, entry_id } = row.entry;
  const requests = join(root, "requests");
  const waiting = inspect(requests) ? readdirSync(directory(requests)).length : 0;
  const answer = !!inspect(join(root, "pending-auth-" + entry_id + ".json"));
  console.log(row.path, cliExecutorLabel(assistant), "入口尾号", entry_id.slice(-6));
  if (target?.kind === "ssh") console.log("写作机", target.name, "设备尾号", target.device_id.slice(-6));
  else console.log(target ? "本机端口 " + String(target.port) : "未指定写作机");
  console.log("申请目录项", waiting, "有待核对答复", answer ? "是" : "否", "本机未关闭委托", sessions);
  for (const host of row.mcp_hosts ?? []) console.log("已登记 MCP", host);
  for (const host of skillTargets(row)) {
    const view = skillView(row, host);
    if (view.skill_sha256)
      console.log("Skill", host, skillState(home, view) === "owned" ? "原件" : "已改写或缺失");
  }
  for (const operation of operations) console.log("待核对操作", operation);
  return operations;
}

export async function chooseRoot(ask: Ask): Promise<string> {
  const roots: string[] = [];
  for (;;) {
    const value = await ask("逐个输入已有安装根目录，一行一个。全部列出后按回车。");
    if (!value) break;
    const root = directory(value);
    if (roots.includes(root)) throw new Error("安装目录重复");
    const row = readRegistration(root);
    if (!row) throw new Error("缺少原登记");
    roots.push(root);
    console.log("安装编号", roots.length);
    describeRoot(root, row);
  }
  const choice = await ask("选择唯一要升级的编号。其余安装、设备及委托保持原样，卸载和撤权需另行确认。");
  const selected = roots[Number(choice) - 1];
  if (!selected || !/^[1-9]\d*$/u.test(choice)) throw new Error("未选择安装");
  return selected;
}
