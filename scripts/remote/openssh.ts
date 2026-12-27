/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：逐项核对系统 OpenSSH 的磁盘配置、真实监听和普通用户对照，发现不支持的覆盖时停止。
 */

import { lstatSync, readdirSync, readFileSync, readlinkSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";
import { SshPublicKeySchema } from "@narrative-maestro/shared";
import { digest } from "../native/package.ts";
import { account, matchWriter, sessionRestrictions } from "./restrictions.ts";
import {
  binary,
  command,
  fragment,
  inactive,
  insist,
  manual,
  owner,
  rootText,
  serviceRunning,
  SetupStop
} from "./system.ts";

const base = "/etc/ssh/sshd_config";
const folder = dirname(fragment);
const publicKey = "/etc/ssh/ssh_host_ed25519_key.pub";
const invalid = "SSH 配置或主机身份校验失败。请管理员检查当前服务的设置。";
const conflict = "SSH 设置有冲突或无法确认专用限制。请管理员检查配置片段顺序、服务启动参数和用户访问规则。";
const stale = "未核实 SSH 服务已加载当前设置，请管理员检查服务和本次启动的监听记录。";
const reloadFailure = "未能重新加载 SSH 服务，请管理员检查。";

function directives(source: string): string[] {
  return source
    .split("\n")
    .map((line) => line.split("#")[0]?.trim().replace(/\s+/gu, " ") ?? "")
    .filter(Boolean);
}

// 只管理标准的开头 Include，拒绝其他来源、条件规则、登录白名单和未知环境指令。
export function standardLayout(main: string, files: ReadonlyMap<string, string>): boolean {
  const first = basename(fragment);
  const lines = directives(main);
  if (!/^Include \/etc\/ssh\/sshd_config\.d\/\*\.conf$/iu.test(lines.shift() ?? "")) return false;
  for (const [name, content] of files) {
    if (name === first) {
      if (content !== matchWriter) return false;
    } else {
      if (!/^[A-Za-z0-9_-][A-Za-z0-9_.-]*\.conf$/u.test(name) || name < first) return false;
      lines.push(...directives(content));
    }
  }
  return !lines.some((line) =>
    /^(?:include|match|allowusers|denyusers|allowgroups|denygroups|setenv)(?: |=)/iu.test(line)
  );
}

function options(output: string, name: string): string[] {
  const prefix = name.toLowerCase() + " ";
  return output
    .split("\n")
    .filter((line) => line.startsWith(prefix))
    .map((line) => line.slice(prefix.length));
}

export function validRestrictions(output: string): boolean {
  return (
    [
      ...sessionRestrictions,
      "StrictModes yes",
      "PermitUserEnvironment no",
      "TrustedUserCAKeys none",
      "ChrootDirectory none"
    ].every((rule) => {
      const [name, ...rest] = rule.split(" ");
      const values = options(output, name ?? "");
      return values.length === 1 && values[0] === rest.join(" ");
    }) &&
    options(output, "acceptenv").every((value) => value === "LANG" || value === "LC_*") &&
    options(output, "setenv").every((value) => value === "none")
  );
}

interface Snapshot {
  control: string;
  port: number;
  pid: number;
  newest: bigint;
  hostKey: string;
}
export type Listener = Pick<Snapshot, "port" | "hostKey" | "control">;
const stamp = (path: string): bigint => lstatSync(path, { bigint: true }).ctimeNs;
function processId(): number {
  const pid = serviceRunning();
  const proc = "/proc/" + String(pid);
  const args = readFileSync(proc + "/cmdline", "utf8")
    .replaceAll("\0", " ")
    .trim();
  insist(
    readlinkSync(proc + "/exe") === binary &&
      /^sshd: \/usr\/sbin\/sshd -D \[listener\](?: \d+ of \d+-\d+ startups)?$/u.test(args),
    conflict
  );
  insist(command("/usr/bin/systemctl", ["is-active", "ssh.service"], inactive) === "active", inactive);
  return pid;
}
const identity = (value: string): string =>
  SshPublicKeySchema.parse(value.trim().split(/\s+/u).slice(0, 2).join(" "));

function parseDisk(user: string, requireMatch: boolean): Snapshot {
  const pid = processId();
  const main = rootText(base);
  const sources = new Map<string, string>();
  const other: string[] = [];
  const configPaths = [base, folder, publicKey];
  for (const name of readdirSync(folder)
    .filter((name) => name.endsWith(".conf"))
    .sort()) {
    const path = join(folder, name);
    const content = rootText(path);
    sources.set(name, content);
    configPaths.push(path);
    if (path !== fragment) other.push(name, digest(content));
  }
  insist(sources.has(basename(fragment)) === requireMatch && standardLayout(main, sources), conflict);
  const hostKey = identity(rootText(publicKey));
  const secret = publicKey.slice(0, -4);
  owner(secret, false);
  configPaths.push(secret);
  insist(
    identity(command("/usr/bin/ssh-keygen", ["-y", "-P", "", "-f", secret], invalid)) === hostKey,
    invalid
  );
  command(binary, ["-t"], invalid);
  const settings = command(binary, ["-T"], invalid);
  const ports = options(settings, "port");
  const port = z.coerce.number().int().min(1).max(65535).parse(ports[0]);
  insist(
    ports.length === 1 &&
      options(settings, "hostkey").includes(secret) &&
      options(settings, "hostkeyalgorithms")[0]?.split(",").includes("ssh-ed25519"),
    conflict
  );
  const resolved = (name: string) =>
    command(
      binary,
      ["-T", "-C", "user=" + name + ",host=localhost,addr=127.0.0.1,laddr=127.0.0.1,lport=" + String(port)],
      invalid
    );
  if (requireMatch) insist(validRestrictions(resolved(account)), conflict);
  // 只留摘要，避免将系统其他用户的设置写入回执或日志。
  const control = digest(JSON.stringify([main, other, settings, resolved(user), hostKey]));
  const newest = configPaths.map(stamp).reduce((a, b) => (a > b ? a : b));
  return { pid, port, newest, hostKey, control };
}

const record = z.object({
  MESSAGE: z.string(),
  _PID: z.string(),
  __REALTIME_TIMESTAMP: z.string().regex(/^\d+$/u)
});
export function freshListener(line: string, pid: number, port: number, newest: bigint): boolean {
  try {
    const data = record.parse(JSON.parse(line));
    return (
      data._PID === String(pid) &&
      /^Server listening on \S+ port \d+\.$/u.test(data.MESSAGE) &&
      data.MESSAGE.endsWith(" port " + String(port) + ".") &&
      BigInt(data.__REALTIME_TIMESTAMP) * 1000n > newest
    );
  } catch {
    return false;
  }
}

function loaded(s: Snapshot): boolean {
  const line = command(
    "/usr/bin/journalctl",
    [
      "-b",
      "_SYSTEMD_UNIT=ssh.service",
      "_EXE=" + binary,
      "_PID=" + String(s.pid),
      "--no-pager",
      "--output-fields=MESSAGE,_PID",
      "-o",
      "json",
      "-g",
      "^Server listening on ",
      "-n",
      "1"
    ],
    stale
  );
  return freshListener(line, s.pid, s.port, s.newest);
}
export function inspectSsh(user: string, managed: boolean): Listener {
  const disk = parseDisk(user, managed);
  insist(loaded(disk) && processId() === disk.pid, stale);
  return disk;
}

export async function reload(user: string, managed: boolean, before: Listener): Promise<void> {
  const disk = parseDisk(user, managed);
  insist(disk.control === before.control, manual);
  command("/usr/bin/systemctl", ["reload", "ssh.service"], reloadFailure);
  // ExecReload 成功只表示已发信号。必须等原进程记录新的监听事件。
  for (let n = 0; n < 40; n++) {
    if (loaded(disk)) {
      const live = inspectSsh(user, managed);
      insist(live.control === before.control, manual);
      return;
    }
    await delay(150);
  }
  throw new SetupStop(stale);
}
