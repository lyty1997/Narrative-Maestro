/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：从运行文件的绝对位置读取唯一登记，离线诊断不打开连接或读取其他会话。
 */

import { cliExecutorLabel } from "@narrative-maestro/shared";
import { dirname } from "node:path";
import { homedir } from "node:os";
import { skillState } from "./skill-files.ts";
import { connectionFiles, sshProgram } from "./ssh.ts";
import { installed, inspect } from "./files.ts";
import { independent } from "./independent.ts";
import { foreground } from "./foreground.ts";
import { acceptReminder } from "./reminder-launch.ts";
import { versionNumber, windowsUse, type Registration } from "./package.ts";
import { holdVersion } from "./version-use.ts";

declare const __MAESTRO_VERSION__: string;
const version = versionNumber.parse(__MAESTRO_VERSION__);
const name = "Narrative Maestro " + version + " v2";

async function main(args: string[]): Promise<number> {
  const [op, option] = args;
  if (op === "--version" && args.length === 1) {
    console.log(name);
    return 0;
  }
  const diagnose = op === "doctor" && args.length === 1;
  const connected = op === "connect" && (args.length === 1 || (args.length === 2 && option === "--jsonl"));
  const jsonl = args.at(-1) === "--jsonl";
  if (diagnose) {
    console.log(name);
    console.log("程序位置", process.execPath);
  }
  let current: Registration;
  let use: ReturnType<typeof holdVersion> | undefined;
  try {
    current = installed(process.execPath);
    if (current.package.version !== version) throw new Error("登记版本不符");
    if (process.platform === "win32" && !diagnose) {
      if (!Object.hasOwn(current.package.files, windowsUse)) throw new Error("登记缺少版本占用文件");
      use = holdVersion(current);
    }
  } catch {
    if (jsonl && !connected) console.log(JSON.stringify({ error_code: "cli.grant_invalid" }));
    console.error("入口未配置或安装内容与登记不符，请核对本机安装。");
    return 2;
  }
  try {
    return await run(current, args, diagnose, connected, jsonl);
  } finally {
    use?.close();
  }
}

async function run(
  current: Registration,
  args: string[],
  diagnose: boolean,
  connected: boolean,
  jsonl: boolean
) {
  if (!args.length) {
    const reminder = await acceptReminder(args);
    if (reminder !== undefined) return reminder;
  }
  if (!diagnose && !connected) return independent(current, jsonl ? args.slice(0, -1) : args, jsonl);
  const { entry } = current;
  if (diagnose) {
    console.log("已登记入口", cliExecutorLabel(entry.assistant));
    const skill = skillState(homedir(), current);
    console.log(
      skill === "owned"
        ? "官方 Skill 文件与登记入口一致。助手是否自动选中还需在宿主核对。"
        : skill === "absent"
          ? "未发现本入口的官方 Skill。如需安装请用安装向导选 5。"
          : "同名 Skill 内容不符或无法核对，请先检查用户目录。"
    );
    if (entry.target?.kind === "ssh") {
      console.log("已指定写作机", entry.target.name);
      try {
        if (!inspect(sshProgram())?.isFile()) throw new Error();
        connectionFiles(dirname(dirname(current.path)), entry.target);
      } catch {
        console.error("未找到受信的系统 OpenSSH 或无法核对已登记的主机及专用凭据。请检查连接设置。");
      }
    } else console.log(entry.target ? "目标为本机写作机。" : "尚未指定写作机。");
    console.log("离线检查没有建立连接，作品授权未核实。");
  }
  if (!entry.target || diagnose) {
    if (!entry.target)
      console.error(
        "请在安装程序中指定本机写作机。连接另一台电脑，请先在写作机“设置 → 外部助手 → 添加电脑”核对准备步骤。"
      );
    return diagnose ? 0 : 2;
  }
  console.error("仅授权必要内容，助手宿主可能保留记录或将输入发送给模型。");
  return foreground(current, jsonl);
}
try {
  process.exitCode = await main(process.argv.slice(2));
} catch {
  console.error("运行中断，请在网页核对原操作。");
  process.exitCode = 1;
}
