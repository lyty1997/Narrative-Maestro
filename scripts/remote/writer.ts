/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：本机管理员可检查和准备 Linux 写作机，网页与远程助手均没有系统管理入口。
 */

import { CLI_CONFIG, CLI_GATE, DEVICE_BYTES } from "@narrative-maestro/shared";
import { lines } from "../maestro/input.ts";
import { inspect } from "../native/files.ts";
import { emptySite, installation, deviceStatus, writerPending } from "./installation.ts";
import { enrollment } from "../../packages/core/src/services/cli-device.ts";
import { removeDevice } from "./remove.ts";
import { approve } from "./approve.ts";
import { inspectSsh } from "./openssh.ts";
import { prepare, preview } from "./prepare.ts";
import { account } from "./restrictions.ts";
import {
  fragment,
  insist,
  manual,
  needRoot,
  runtime,
  serviceRunning,
  setupLock,
  SetupStop,
  terminal,
  tmpfiles
} from "./system.ts";

declare const __MAESTRO_GATE__: string;
const input = lines(process.stdin);
const interrupted = new AbortController();
const stop = (): void => {
  interrupted.abort();
  process.stdin.destroy();
};
async function ask(prompt: string): Promise<string> {
  console.log(prompt);
  const line = await input.next();
  if (
    line.done ||
    typeof line.value !== "string" ||
    line.value.length > DEVICE_BYTES + 1 ||
    interrupted.signal.aborted
  )
    throw new SetupStop("未收到本人确认，已停止。");
  return line.value.replace(/\r$/u, "");
}
function describe(): void {
  console.log("缺少专用入口。可在本机选择“准备连接”或运行 maestro-writer prepare。");
  console.log("仅为本工具新增专用账号、空的设备清单、固定登录程序和受限目录。");
  console.log("会检查并重载正在运行的 SSH 服务，不会启用服务或更改个人设置、防火墙和公网访问。");
}
async function run(args: string[]): Promise<number> {
  terminal();
  const action = args.length
    ? args[0]
    : await ask("外部助手 · 添加电脑\n1 检查连接    2 准备连接    3 连接状态    4 允许连接    5 移除电脑");
  insist(
    args.length <= 1 &&
      action &&
      ["1", "2", "3", "4", "5", "inspect", "prepare", "status", "approve", "remove"].includes(action),
    "请选择 inspect、prepare、status、approve 或 remove。"
  );
  const creating = action === "prepare" || action === "2";
  const removing = action === "remove" || action === "5";
  const reporting = action === "status" || action === "3";
  serviceRunning();
  if (process.getuid?.() !== 0 || process.geteuid?.() !== 0) {
    if (!inspect(CLI_CONFIG)) describe();
    throw new SetupStop(needRoot);
  }
  insist(!inspect(setupLock), "设置尚未结束，请管理员检查本机准备进度。");
  let site;
  if (emptySite()) {
    describe();
    if (!creating) {
      inspectSsh("nobody", false);
      return 1;
    }
    const name = await ask("请输入正在运行 Narrative Maestro 写作服务的普通 Linux 用户名。");
    const plan = preview(name, __MAESTRO_GATE__);
    console.log("准备连接 · 请管理员核对以下改动");
    console.log("写作服务账号", plan.service.name, "现有 SSH 端口", plan.listener.port);
    console.log(
      "新增无管理权限的专用账号",
      account,
      "账号与组编号",
      plan.accountNumber,
      "固定登录程序",
      CLI_GATE
    );
    console.log("新增受管 SSH 片段", fragment, "仅允许专用公钥和写作工具，禁止终端和转发。");
    console.log("新增空登记", CLI_CONFIG, "和仅限写作服务与专用入口使用的目录", runtime);
    console.log("重启时由系统按", tmpfiles, "恢复这个目录，不自动启动服务。");
    console.log("检查通过后只重载现有 SSH 服务。尚未添加电脑或分享作品。");
    if ((await ask("输入 PREPARE 确认准备连接，其他输入取消。")) !== "PREPARE") {
      console.log("已取消，未写入。");
      return 0;
    }
    site = await prepare(plan, interrupted.signal);
  } else {
    try {
      site = installation(__MAESTRO_GATE__, removing || reporting);
    } catch (cause) {
      throw cause instanceof SetupStop ? cause : new SetupStop(manual);
    }
    if (creating) console.log("已有专用入口，未改动现有配置。");
  }
  const status = await deviceStatus(site);
  if (!status) throw new SetupStop(writerPending);
  for (const device of site.registry.devices) {
    const label = enrollment(device)?.request.data.device_name ?? "管理员预设";
    const id = device.deviceId.toLowerCase();
    const state = status.disabled.includes(id)
      ? "已禁用待清理"
      : site.missing?.includes(id)
        ? "公钥缺失，旧连接可能仍可用"
        : status.pending.includes(id)
          ? "待核对"
          : "已连接";
    console.log(label, id, state);
  }
  for (const old of site.registry.removed ?? []) console.log(old.deviceId, "已移除");
  if (removing) {
    await removeDevice(site, __MAESTRO_GATE__, ask, interrupted.signal);
    return 0;
  }
  if (status.disabled.length || site.missing?.length)
    throw new SetupStop("请使用 remove 和对应设备编号完成清理。");
  if (action === "approve" || action === "4") {
    await approve(site, __MAESTRO_GATE__, ask, interrupted.signal);
    return 0;
  }
  console.log("写作机已就绪。请在另一台电脑选择“连接另一台电脑”。添加电脑不会分享作品。");
  return 0;
}
process.umask(0o077);
const signals = ["SIGHUP", "SIGINT", "SIGTERM"] as const;
for (const signal of signals) process.on(signal, stop);
try {
  process.exitCode = await run(process.argv.slice(2));
} catch (cause) {
  console.error(
    cause instanceof SetupStop
      ? cause.message
      : "未能核实写作机设置。请管理员检查安装包、受管文件和系统服务。"
  );
  process.exitCode = 1;
} finally {
  process.stdin.destroy();
  for (const signal of signals) process.off(signal, stop);
}
