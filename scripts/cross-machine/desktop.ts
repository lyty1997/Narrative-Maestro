/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：仅在测试虚拟机启动双包安装与设备首配，逐项核对包摘要、系统用户和实际设备目标。
 */
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { userInfo, hostname } from "node:os";
import { once } from "node:events";
import { execFileSync, spawn } from "node:child_process";
import { statfsSync, statSync } from "node:fs";
import { directory, inspect, readRegistration, verifyFiles } from "../native/files.ts";
import { releaseFiles, windowsDesktop, type Manifest } from "../native/package.ts";
import { verifyWindowsBuild } from "./desktop-packages.ts";
import { Blocked, guard, inventory, owner, type Inventory, type Owner } from "./lab.ts";
import { checkDevice, type Device } from "./client.ts";

const powershell = "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe";
export const base = "C:\\ProgramData\\NarrativeMaestroLab";

// 只核对确定会复制的文件下限。安装器、Edge 及系统可能还会用到其他空间。
export function checkCapacity(available: bigint, sizes: readonly bigint[]) {
  guard(available >= 0n && sizes.length > 0 && sizes.every((s) => s >= 0n));
  const needed = sizes.reduce((a, b) => a + b, 0n);
  if (available < needed) throw new Blocked("测试盘空间不足");
}
export function checkInstallSpace(exe: string, release: Manifest) {
  const fs = statfsSync(directory(base), { bigint: true });
  checkCapacity(
    fs.bavail * fs.bsize,
    releaseFiles(release).map((name) => statSync(join(dirname(exe), name), { bigint: true }).size)
  );
}

export function checkMachine(expected: string, observed: string, name: string) {
  guard(/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/u.test(expected));
  guard(observed.toLowerCase() === expected && name.toLowerCase() === "nm-" + expected.slice(0, 8));
}
export function verifyMachine(instance: string) {
  guard(process.platform === "win32");
  const uuid = execFileSync(
    powershell,
    [
      "-NoProfile",
      "-NonInteractive",
      "-Command",
      "(Get-CimInstance Win32_ComputerSystemProduct -ErrorAction Stop).UUID"
    ],
    { encoding: "utf8", windowsHide: true, timeout: 15000 }
  ).trim();
  checkMachine(instance, uuid, hostname());
}

export function desktopRoot(run: string, expected: string, observed: string): string {
  guard(/^[a-f0-9]{24}$/u.test(run) && /^nm-lab-[ab]$/u.test(expected) && observed === expected);
  return join(base, "runs", run, expected);
}

// 使用与首配相同的安装向导，只允许准备端分配给当前测试身份的空目录。
export async function desktopProbe(
  run: string,
  user: string,
  exe: string,
  dest: string,
  report: (step: string) => void
): Promise<void> {
  const root = desktopRoot(run, user, userInfo().username);
  guard(directory(root) === root && dirname(dirname(dest)) === root);
  guard(directory(dirname(dest)) === dirname(dest) && !inspect(dest));
  await drive(user, exe, { action: "install", dest }, report);
  const row = readRegistration(dest);
  guard(row?.entry.target === null);
  verifyFiles(dirname(row.path), row.package);
  await drive(user, row.path, { action: "probe" }, report);
  guard(readRegistration(dest)?.entry.target === null);
}

export function desktopFailure(code: unknown): string {
  const stages = [
    "window",
    "directory",
    "preview",
    "dialog",
    "plan",
    "confirm",
    "finish",
    "close",
    "connect",
    "discovery",
    "address",
    "code",
    "cancel",
    "pair",
    "set-path",
    "read-path",
    "inspect",
    "inspect-pattern",
    "inspect-click",
    "initial"
  ];
  const reasons = ["", "-timeout", "-gone", "-disabled", "-invalid", "-com", "-access"];
  if (code === null) return "timeout";
  if (typeof code !== "number" || !Number.isSafeInteger(code)) return "driver";
  const stage = stages[(code % 100) - 10];
  const reason = reasons[Math.floor(code / 100)];
  return stage && reason !== undefined ? stage + reason : "driver";
}

async function drive(
  user: string,
  exe: string,
  request:
    | { action: "install"; dest: string }
    | { action: "probe" }
    | { action: "pair"; writer: string; manual: boolean; code: string },
  report?: (step: string) => void
) {
  const cwd = dirname(exe);
  const parent = spawn(exe, [], { cwd, stdio: "ignore", windowsHide: true, timeout: 150000 });
  const closed = new Promise<number | null>((resolve) => {
    parent.once("close", resolve);
    parent.once("error", () => {
      resolve(null);
    });
  });
  try {
    guard(parent.pid);
    const ui = spawn(fileURLToPath(new URL("./lab-desktop.exe", import.meta.url)), [], {
      windowsHide: true,
      timeout: 120000,
      stdio: ["pipe", "ignore", "ignore"]
    });
    const exit = once(ui, "close");
    ui.stdin.on("error", () => ui.kill());
    ui.stdin.end(
      JSON.stringify({ ...request, user, desktop: join(cwd, windowsDesktop), parent: parent.pid }) + "\n"
    );
    const code: unknown = (await exit)[0];
    if (code !== 0) report?.(desktopFailure(code));
    guard(code === 0);
  } catch (error) {
    if (parent.exitCode === null && parent.signalCode === null) parent.kill();
    await closed;
    throw error;
  }
  guard((await closed) === 0);
}
export function trustedPackage(input: Inventory, claim: Owner, managed = false) {
  const lab = inventory.parse(input);
  const lease = owner.parse(claim);
  if (managed) guard(lease.run === lease.slot);
  guard(
    lab.slot === lease.slot && lease.sha256 === lab.packages[lease.build] && lab.version === lease.version
  );
  const user = lab.windows.user;
  guard(userInfo().username === user);
  verifyMachine(lab.windows.instance);
  // 固定任务只用本轮目录，任何缺件均停止，不能回退到人工短批的全局包。
  const { exe, release } = managed
    ? verifyWindowsBuild(join(base, "runs", lease.run, "packages", lease.build), lease.sha256)
    : checkPackage(lease.build, lease.sha256);
  guard(release.version === lease.version);
  const dest = join(directory(desktopRoot(lease.run, user, userInfo().username)), "client");
  return { dest, exe, user, release };
}
export function checkPackage(build: Owner["build"], expected: string) {
  return verifyWindowsBuild(join(base, "packages", build), expected);
}
export async function install(
  lab: Inventory,
  lease: Owner,
  report?: (stage: string) => void,
  managed = false
) {
  const { dest, user, exe, release } = trustedPackage(lab, lease, managed);
  guard(!inspect(dest));
  checkInstallSpace(exe, release);
  if (managed) {
    const { checkBatchIdentity, installOffline } = await import("./desktop-background.ts");
    checkBatchIdentity(user);
    report?.("background-install");
    installOffline(exe, dest);
  } else await drive(user, exe, { action: "install", dest }, report);
  const row = readRegistration(dest);
  guard(
    row?.entry.target === null &&
      !row.mcp_hosts?.length &&
      !row.skill_sha256 &&
      !Object.keys(row.skill_copies ?? {}).length
  );
  guard(JSON.stringify(row.package) === JSON.stringify(release));
  verifyFiles(dirname(row.path), row.package);
  return row.entry.entry_id;
}
export async function pair(
  lab: Inventory,
  lease: Owner,
  entry: string,
  code: string,
  manual: boolean,
  report?: (stage: string) => void,
  managed = false,
  signal?: AbortSignal
): Promise<Device> {
  const { dest, user, release } = trustedPackage(lab, lease, managed);
  const before = readRegistration(dest);
  guard(
    before?.entry.target === null &&
      before.entry.entry_id === entry &&
      JSON.stringify(before.package) === JSON.stringify(release)
  );
  verifyFiles(dirname(before.path), before.package);
  guard(/^[A-Z2-9]{4}-[A-Z2-9]{4}$/u.test(code));
  if (managed) {
    guard(signal);
    const { checkBatchIdentity, firstBackgroundPair } = await import("./desktop-background.ts");
    checkBatchIdentity(user);
    report?.("background-pair");
    await firstBackgroundPair(before, lab.writer, code, signal);
  } else await drive(user, before.path, { action: "pair", code, manual, writer: lab.writer }, report);
  const row = readRegistration(dest);
  guard(row?.entry.target?.kind === "ssh" && row.entry.entry_id === entry && row.path === before.path);
  const binary = release.files["narrative-maestro.exe"];
  guard(binary);
  const d = {
    lab,
    exe: row.path,
    binary,
    device: row.entry.target.device_id
  };
  checkDevice(d);
  return d;
}
