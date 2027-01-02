/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：仅由写作机本人从终端执行固定的系统检查，按本机账号和目录核对所有权。
 */

import { spawnSync } from "node:child_process";
import { lstatSync, readFileSync, type Stats } from "node:fs";
import { dirname } from "node:path";
import { z } from "zod";
import { CLI_CONFIG, CLI_GATE, CLI_SOCKET } from "@narrative-maestro/shared";
import { checkedBytes, inspect } from "../native/files.ts";
import { account } from "./restrictions.ts";

export const home = dirname(CLI_CONFIG) + "/empty";
export const runtime = dirname(CLI_SOCKET);
export const gateDir = dirname(CLI_GATE);
export const tmpfiles = "/etc/tmpfiles.d/narrative-maestro.conf";
export const suspended = "/usr/sbin/nologin";
export const fragment = "/etc/ssh/sshd_config.d/00-narrative-maestro.conf";
export const setupLock = "/run/narrative-maestro-setup.lock";

export class SetupStop extends Error {}
export function insist(condition: unknown, reason: string): asserts condition {
  if (!condition) throw new SetupStop(reason);
}
export const manual = "现有配置不完整或存在冲突。请管理员核对专用账号、目录和受管文件，未覆盖已有内容。";
export const inactive = "SSH 服务未运行。请管理员先检查并启动已有服务，再重新检查。";
export const needRoot = "请在写作机本机终端以管理员身份重新检查。";
export const requireTty = "请本人在 Linux 写作机本机终端中运行。";
export const binary = "/usr/sbin/sshd";

export function command(program: string, args: readonly string[], reason: string, absent?: number): string {
  const result = spawnSync(program, args, {
    cwd: "/",
    shell: false,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
    env: { NODE_ENV: "production", PATH: "/usr/sbin:/usr/bin:/sbin:/bin", LC_ALL: "C", SYSTEMD_COLORS: "0" },
    timeout: 20000,
    killSignal: "SIGKILL",
    maxBuffer: 1024 * 1024
  });
  if (absent !== undefined && !result.error && result.status === absent) return "";
  insist(!result.error && result.status === 0, reason);
  return result.stdout.trimEnd();
}

export function terminal(): void {
  insist(
    process.platform === "linux" &&
      process.stdin.isTTY &&
      process.stdout.isTTY &&
      process.stderr.isTTY &&
      !["SSH_TTY", "SSH_CLIENT", "SSH_CONNECTION"].some((key) => process.env[key] !== undefined),
    requireTty
  );
  // sudo 可能清除 SSH 环境。沿当前终端的父进程检查远程登录，不输出进程参数。
  let pid = process.ppid;
  for (let count = 0; pid > 1; count++) {
    insist(count < 64, requireTty);
    const record = readFileSync("/proc/" + String(pid) + "/stat", "utf8");
    const name = record.slice(record.indexOf("(") + 1, record.lastIndexOf(")"));
    insist(!/^sshd(?:$|[-: ])/u.test(name), requireTty);
    pid = z.coerce
      .number()
      .int()
      .nonnegative()
      .parse(record.slice(record.lastIndexOf(")") + 2).split(" ")[1]);
  }
}

export function owner(path: string, dir: boolean, uid = 0, gid?: number, mode?: number): Stats {
  const item = lstatSync(path);
  insist(
    (dir ? item.isDirectory() : item.isFile() && item.nlink === 1) &&
      item.uid === uid &&
      (gid === undefined || item.gid === gid) &&
      (mode === undefined ? !(item.mode & 0o022) : (item.mode & 0o7777) === mode),
    manual
  );
  return item;
}

export function parents(): void {
  for (const path of [
    "/etc",
    "/etc/ssh",
    "/etc/tmpfiles.d",
    dirname(fragment),
    "/usr",
    "/usr/local",
    "/usr/local/lib",
    "/run"
  ])
    owner(path, true);
}

export function rootText(path: string, gid?: number, mode?: number): string {
  owner(path, false, 0, gid, mode);
  return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(checkedBytes(path, 1024 * 1024));
}

export interface User {
  name: string;
  uid: number;
  gid: number;
  dir: string;
  shell: string;
}
const nameSchema = z.string().regex(/^[a-z_][a-z0-9_-]{0,31}$/u);
const number = z.coerce.number().int().positive().max(4294967294);
function entry(source: string): User {
  const [name, , uid, gid, , dir, shell] = z
    .tuple([nameSchema, z.string(), number, number, z.string(), z.string(), z.string()])
    .parse(source.split(":"));
  return { name, uid, gid, dir, shell };
}
function get(table: "passwd" | "group", key: string | number): string {
  return command("/usr/bin/getent", [table, String(key)], manual, 2);
}

export function serviceUser(value: string | number): User {
  const reason =
    process.env["TERM"] === "linux"
      ? "Check the Linux service user. Use an existing non-root account, not nm-writer."
      : "请核对运行写作服务的普通 Linux 用户名，不能使用管理员或专用连接账号。";
  insist(typeof value === "number" || nameSchema.safeParse(value).success, reason);
  const row = get("passwd", value);
  insist(row, reason);
  try {
    const user = entry(row);
    insist(
      user.name !== account &&
        (typeof value === "number" ? user.uid === value : user.name === value) &&
        get("passwd", user.uid) === row &&
        get("passwd", user.name) === row,
      reason
    );
    return user;
  } catch {
    throw new SetupStop(reason);
  }
}

export function available(): boolean {
  return !get("passwd", account) && !get("group", account);
}

// 容器或 chroot 的服务可能只在内核里占用编号，宿主 getent 查不到对应账号。
const occupied = "系统账号或组编号已被使用，或无法核对。请管理员检查账号范围和在用的服务。";
function activeNumbers(): Set<number> {
  const result = command(
    "/usr/bin/ps",
    ["-e", "-ww", "--no-headers", "-o", "ruid,euid,suid,fuid,rgid,egid,sgid,fgid,supgid"],
    occupied
  );
  insist(/^[\s\d,-]+$/u.test(result) && result.includes("0"), occupied);
  return new Set(result.split(/[\s,-]+/u).map(Number));
}
export function chooseNumber(source: string, used: Set<number>, taken: (id: number) => boolean): number {
  const settings = new Map<string, number>();
  for (const line of source.split("\n")) {
    const parts = line.split("#")[0]?.trim().split(/\s+/u);
    const key = parts?.[0];
    if (!key || !/^(?:SYS_[UG]ID_M(?:IN|AX)|[UG]ID_MIN)$/u.test(key)) continue;
    const value = parts[1];
    insist(!settings.has(key) && parts.length === 2 && value && /^[1-9]\d{0,9}$/u.test(value), occupied);
    settings.set(key, number.parse(value));
  }
  const low = Math.max(settings.get("SYS_UID_MIN") ?? 101, settings.get("SYS_GID_MIN") ?? 101);
  const high = Math.min(
    settings.get("SYS_UID_MAX") ?? (settings.get("UID_MIN") ?? 1000) - 1,
    settings.get("SYS_GID_MAX") ?? (settings.get("GID_MIN") ?? 1000) - 1
  );
  for (let id = high; id >= low; id--) {
    if (!used.has(id) && !taken(id)) return id;
  }
  throw new SetupStop(occupied);
}
export function freeNumber(): number {
  return chooseNumber(rootText("/etc/login.defs"), activeNumbers(), (id) =>
    Boolean(get("passwd", id) || get("group", id))
  );
}
export function unusedLogin(user: User, expected: number): void {
  insist(user.uid === expected && user.gid === expected && !activeNumbers().has(expected), occupied);
}

export function loginUser(shell: string): User {
  const row = get("passwd", account);
  const user = entry(row);
  insist(
    user.name === account && user.dir === home && user.shell === shell && get("passwd", user.uid) === row,
    manual
  );
  const group = get("group", account);
  insist(
    group === account + ":x:" + String(user.gid) + ":" &&
      get("group", user.gid) === group &&
      command("/usr/bin/id", ["-G", account], manual) === String(user.gid) &&
      command("/usr/bin/passwd", ["-S", account], manual).split(/\s+/u)[1] === "L",
    manual
  );
  return user;
}

export function noSharedUser(service: User, login: User): void {
  insist(
    service.uid !== login.uid &&
      service.gid !== login.gid &&
      !command("/usr/bin/id", ["-G", service.name], manual).split(/\s+/u).includes(String(login.gid)),
    manual
  );
}
export const bootDirectory = (user: User): string =>
  "d " + runtime + " 2750 " + String(user.uid) + " " + account + " -\n";
export function currentService(): User {
  const plan = rootText(tmpfiles, 0, 0o644);
  const user = serviceUser(number.parse(plan.split(" ")[3]));
  insist(plan === bootDirectory(user), manual);
  return user;
}
export function serviceRunning(): number {
  insist(
    inspect(binary)?.isFile(),
    "缺少 OpenSSH 服务端。请管理员按系统说明安装 OpenSSH Server，本程序不会安装或启用服务。"
  );
  const pid = command("/usr/bin/systemctl", ["show", "--value", "-p", "MainPID", "ssh.service"], inactive);
  insist(/^[1-9]\d*$/u.test(pid), inactive);
  return Number(pid);
}
