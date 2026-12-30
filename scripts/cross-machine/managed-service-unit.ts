/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：核对固定程序原件、实际加载的系统单元和当前进程归属，拒绝手工仿冒服务。
 */
import { statSync } from "node:fs";
import { getAsset, isSea } from "node:sea";
import { checkedBytes, fileHash, sameFile } from "../native/files.ts";
import { digest } from "../native/package.ts";
import { command, manual, owner, rootText, terminal } from "../remote/system.ts";
import { writerInstance } from "./dedicated.ts";
import { guard } from "./lab.ts";

export const servicePaths = Object.freeze({
  config: "/etc/nm348-managed",
  base: "/var/lib/nm348-managed",
  image: "/usr/local/sbin/nm348-writer-manager",
  unit: "/etc/systemd/system/nm348-writer.service"
});
const fields = [
  "LoadState",
  "ActiveState",
  "SubState",
  "FragmentPath",
  "DropInPaths",
  "NeedDaemonReload",
  "MainPID",
  "InvocationID",
  "UnitFileState"
] as const;
type Context = { mode: "approval" } | { mode: "system"; pid: number; invocation: string };

export function checkLoadedUnit(text: string, context: Context) {
  const values = new Map<string, string>();
  for (const line of text.split("\n")) {
    const index = line.indexOf("=");
    const key = line.slice(0, index);
    guard(index > 0 && fields.some((f) => key === f) && !values.has(key));
    values.set(key, line.slice(index + 1));
  }
  guard(values.size === fields.length && values.get("LoadState") === "loaded");
  guard(values.get("NeedDaemonReload") === "no" && values.get("DropInPaths") === "");
  guard(values.get("FragmentPath") === servicePaths.unit);
  const enabled = values.get("UnitFileState");
  if (context.mode === "approval") {
    guard(enabled === "disabled" && values.get("MainPID") === "0");
    guard(values.get("ActiveState") === "inactive" && values.get("SubState") === "dead");
    return;
  }
  guard(
    (enabled === "enabled" || enabled === "disabled") && Number.isSafeInteger(context.pid) && context.pid > 1
  );
  guard(/^[a-f0-9]{32}$/u.test(context.invocation) && context.invocation !== "0".repeat(32));
  guard(values.get("MainPID") === String(context.pid) && values.get("InvocationID") === context.invocation);
  guard(values.get("ActiveState") === "active" && values.get("SubState") === "running");
}

// 停用也核实本机程序和本机终端，但不能依赖服务仍处于运行态或旧单元仍正常。
export function requireFixedImage(mode: "console" | "system") {
  guard(isSea() && process.platform === "linux" && process.arch === "x64" && process.argv.length === 2);
  guard(
    process.getuid?.() === 0 &&
      process.geteuid?.() === 0 &&
      process.getgid?.() === 0 &&
      process.getegid?.() === 0
  );
  if (mode === "console") terminal();
  else guard(process.ppid === 1 && !process.stdin.isTTY && !process.stdout.isTTY && !process.stderr.isTTY);
  for (const path of ["/usr", "/usr/local", "/usr/local/sbin", "/etc", "/var", "/var/lib"]) owner(path, true);
  guard(rootText("/etc/machine-id").trim() === writerInstance.replaceAll("-", ""));
  guard(process.execPath === servicePaths.image);
  const image = owner(servicePaths.image, false, 0, 0, 0o700);
  guard(sameFile(image, statSync("/proc/self/exe")));
  return fileHash(servicePaths.image);
}

export function requireServiceUnit(mode: Context["mode"]) {
  for (const path of ["/etc/systemd", "/etc/systemd/system"]) owner(path, true);
  owner(servicePaths.unit, false, 0, 0, 0o644);
  const raw = checkedBytes(servicePaths.unit, 8192);
  guard(raw.equals(Buffer.from(getAsset("unit"))));
  const state = command(
    "/usr/bin/systemctl",
    ["show", "--all", "--no-pager", "--property=" + fields.join(","), "nm348-writer.service"],
    manual
  );
  if (mode === "system") {
    const invocation = process.env["INVOCATION_ID"];
    guard(invocation);
    checkLoadedUnit(state, { mode, pid: process.pid, invocation });
  } else checkLoadedUnit(state, { mode });
  guard(raw.equals(checkedBytes(servicePaths.unit, 8192)));
  return digest(raw);
}
