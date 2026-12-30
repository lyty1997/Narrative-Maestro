/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：专机传送只允许核准的单一来源、固定登录程序、无命令会话和独占普通身份。
 */
import { z } from "zod";
import { SshPublicKeySchema } from "@narrative-maestro/shared";
import { digest } from "../native/package.ts";
import { sshFingerprint } from "../remote/authenticated-key.ts";
import { writerAddress } from "./dedicated.ts";
import { guard } from "./lab.ts";
import { transferHome, transferReceipt, transferUser } from "./managed-service-transfer-policy.ts";

export const entryProgram = "/usr/local/bin/nm348-transfer";
export const entrySocket = "/run/nm348-transfer.sock";

// 固定程序只带公开的预备结果和实际端口。不能由远端或运行时参数配置目标。
export const entryScope = transferReceipt
  .pick({
    account: true,
    instance: true,
    source: true,
    uid: true,
    key: true,
    fingerprint: true
  })
  .extend({ source: z.literal("192.168.0.163"), port: z.int().min(1).max(65535) });
export type EntryScope = Readonly<z.infer<typeof entryScope>>;

export function entryLine(input: EntryScope, raw: Buffer) {
  const slot = entryScope.parse(input);
  guard(digest(raw) === slot.key);
  const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(raw);
  const tail = " nm348-transfer-164\r\n";
  guard(text.endsWith(tail));
  const key = SshPublicKeySchema.parse(text.slice(0, -tail.length));
  guard(sshFingerprint(key) === slot.fingerprint);
  // 不新增 Match。原注释、换行和任何外来选项都不进入唯一有效行。
  return 'restrict,from="' + slot.source + '/32",command="' + entryProgram + '" ' + key + "\n";
}

export interface LoginContext {
  readonly directory: string;
  readonly uid: number | undefined;
  readonly effective: number | undefined;
  readonly group: number | undefined;
  readonly effectiveGroup: number | undefined;
  readonly groups: readonly number[] | undefined;
  readonly args: readonly string[];
  readonly tty: boolean;
  readonly env: Readonly<Record<string, string | undefined>>;
}
// 普通传送账号不能读封存目录里的原始材料，用固定行还原公开输入并反查两项绑定。
export function checkEntryLine(input: EntryScope, bytes: Buffer) {
  const line = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  const start = line.indexOf("ssh-ed25519 ");
  guard(start > 0 && line.endsWith("\n"));
  const pub = Buffer.from(line.slice(start, -1) + " nm348-transfer-164\r\n");
  guard(bytes.equals(Buffer.from(entryLine(input, pub))));
}
export function checkEntryLogin(input: EntryScope, current: LoginContext) {
  const slot = entryScope.parse(input);
  const { uid } = slot;
  guard([current.uid, current.effective, current.group, current.effectiveGroup].every((n) => n === uid));
  guard(current.groups?.every((n) => n === uid));
  guard(!current.tty && current.directory === transferHome);
  // 登录 shell 自身就是无 shell 功能的固定程序，只接受公钥约束产生的 -c。
  guard(current.args.length === 2 && current.args[0] === "-c" && current.args[1] === entryProgram);
  const env = current.env;
  guard(env["HOME"] === transferHome && env["USER"] === transferUser && env["LOGNAME"] === transferUser);
  guard(env["SHELL"] === entryProgram);
  for (const name of [
    "SSH_TTY",
    "SSH_ORIGINAL_COMMAND",
    "SSH_AUTH_SOCK",
    "SSH_AGENT_PID",
    "DISPLAY",
    "BASH_ENV",
    "ENV",
    "NODE_OPTIONS",
    "NODE_PATH",
    "LD_PRELOAD",
    "LD_LIBRARY_PATH"
  ]) {
    guard(env[name] === undefined);
  }
  const sourcePort = env["SSH_CONNECTION"]?.split(" ")[1];
  guard(sourcePort && /^[1-9][0-9]{0,4}$/u.test(sourcePort) && Number(sourcePort) <= 65535);
  guard(env["SSH_CONNECTION"] === [slot.source, sourcePort, writerAddress, slot.port].join(" "));
  guard(env["SSH_CLIENT"] === [slot.source, sourcePort, slot.port].join(" "));
}
