/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：独立安装程序供作者核对安装、配置与卸载，写作客户端不提供这些命令。
 */

import { dirname, join } from "node:path";
import { cliExecutorLabel, createUuidV7, DEVICE_BYTES } from "@narrative-maestro/shared";
import { addComputer } from "./wizard.ts";
import { lines } from "../maestro/input.ts";
import { checkedBytes, directory, inspect, localPath, readRegistration, verifyFiles } from "./files.ts";
import { apply, plan } from "./install.ts";
import { chooseSkill, skillGuide } from "./skill-choice.ts";
import { assistant, digest, manifest, target, type Entry } from "./package.ts";

declare const __MAESTRO_MANIFEST__: string;

const input = lines(process.stdin);
async function ask(prompt: string): Promise<string> {
  console.log(prompt);
  const line = await input.next();
  if (line.done || typeof line.value !== "string" || line.value.length > DEVICE_BYTES + 1)
    throw new Error("输入不完整");
  return line.value.replace(/\r$/u, "");
}

async function choose(): Promise<Entry> {
  console.log("每个助手使用单独的安装目录。选择一个写作入口。");
  for (const [i, name] of assistant.options.entries()) console.log(i + 1, cliExecutorLabel(name));
  const selected = await ask("请输入助手序号。");
  if (!/^[1-4]$/u.test(selected)) throw new Error("无效助手");
  const owner = assistant.parse(assistant.options[Number(selected) - 1]);
  const value = await ask("在本机写作请输入服务端口。连接另一台电脑或稍后设置，请直接回车。");
  if (value && !/^[1-9]\d{0,4}$/u.test(value)) throw new Error("端口无效");
  return {
    entry_id: createUuidV7(),
    assistant: owner,
    target: value ? target.parse({ kind: "local", port: Number(value) }) : null
  };
}

let stage = "安装包校验";
// 操作系统错误和子进程消息可能包含路径及环境信息，终端只显示核实过的原因。
function remedy(cause: unknown): string {
  if (!(cause instanceof Error)) return "请核对安装目录和可信版本。";
  const code = "code" in cause ? cause.code : null;
  switch (code) {
    case "ENOSPC":
    case "EDQUOT":
    case "EFBIG":
      return "存储空间或文件配额不足。请先释放空间再重试。";
    case "EEXIST":
      return "已有同名文件或安装任务。请先检查登记和版本目录。";
    case "EPERM":
    case "EACCES":
    case "ETXTBSY":
    case "EBUSY":
      return "程序正在使用或权限不足。请关闭工具并核对目录权限。";
    case "ENOENT":
      return "文件缺失，请核对解压目录和安装所需的父目录。";
    case "ETIMEDOUT":
      return "新程序自检超时，请先检查本机运行环境。";
  }
  if (cause.cause) return remedy(cause.cause);
  return "请核对可信版本、入口和本机路径，保留个人改动后重新检查。";
}
async function run(): Promise<void> {
  if (process.argv.length !== 2) throw new Error("不支持启动参数");
  const source = dirname(process.execPath);
  const bytes = checkedBytes(join(source, "manifest.json"));
  if (digest(bytes) !== __MAESTRO_MANIFEST__) throw new Error("安装清单被替换");
  const release = manifest.parse(JSON.parse(bytes.toString("utf8")));
  verifyFiles(source, release);
  stage = "选择目录或读取登记";
  console.log("Narrative Maestro", release.version, release.platform, release.arch, "v2");
  const action = await ask(
    "1 安装或升级程序    2 重新指定助手和写作机    3 卸载    4 连接另一台电脑    5 安装或升级程序并勾选对应助手的官方 Skill"
  );
  if (!/^[12345]$/u.test(action)) throw new Error("不支持的选项");
  const installing = action === "1" || action === "5";
  const root = localPath(await ask("粘贴专用安装目录的绝对路径，父目录须已存在。"));
  if (inspect(root)) directory(root);
  const prior = readRegistration(root);
  if (!installing && !prior) throw new Error("未找到已有安装");
  // 重新配置与设备核对都沿用现有程序。同一版本号的另一次构建也须核对文件摘要。
  if ((action === "2" || action === "4") && JSON.stringify(prior?.package) !== JSON.stringify(release)) {
    console.error("已有安装与当前包不一致。请用原安装包，或先选择 1 升级到新版本。原登记未改变。");
    process.exitCode = 1;
    return;
  }
  if (action === "4" && prior) {
    const controller = new AbortController();
    const cancel = () => {
      controller.abort();
      process.stdin.destroy();
    };
    process.once("SIGINT", cancel);
    process.once("SIGTERM", cancel);
    try {
      process.exitCode = await addComputer(prior, ask, controller.signal);
    } finally {
      process.off("SIGINT", cancel);
      process.off("SIGTERM", cancel);
    }
    return;
  }
  stage = "选择入口或核对版本";
  const entry = action === "3" ? undefined : installing && prior ? prior.entry : await choose();
  const job = plan(root, release, prior, entry);
  if (prior) console.log("现有入口", prior.path, cliExecutorLabel(prior.entry.assistant));
  if (job.next) {
    console.log("将登记", job.next.path, cliExecutorLabel(job.next.entry.assistant));
    console.log(
      job.next.entry.target?.kind === "ssh"
        ? "已指定写作机 " + job.next.entry.target.name
        : job.next.entry.target
          ? "本机写作机，端口 " + String(job.next.entry.target.port)
          : "未指定写作机，保持离线。"
    );
  }
  if (prior && prior.path !== job.next?.path)
    console.log("将移除旧登记，清理清单内未改动的文件。仍在使用或无法核对时保留。");
  if (action === "2") console.log("原入口将停用，须重新配对。");
  stage = "核对官方 Skill 和同名目录";
  const skill = await chooseSkill(job, action === "5", ask);
  console.log("不修改系统搜索路径、SSH 或助手的信任设置。");
  if (skill === false || (await ask("核对以上变更，输入 YES 执行，其他输入取消。")) !== "YES") {
    console.log("已取消，未写入。");
    return;
  }
  stage = "独占写入与自检";
  apply(job, source, skill);
  if (!job.next) {
    console.log("已移除工具登记。网页授权请另行收回。");
    return;
  }
  console.log("已登记", job.next.path);
  if (skill) skillGuide(skill);
  console.log(
    "先运行 doctor。连接另一台电脑，请在本安装程序中选 4，并在写作机打开“设置 → 外部助手 → 添加电脑”并核对准备步骤。"
  );
}

try {
  await run();
} catch (cause) {
  console.error(stage + "失败。" + remedy(cause));
  process.exitCode = 1;
} finally {
  process.stdin.destroy();
}
