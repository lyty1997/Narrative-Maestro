/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：只从 OpenSSH 的单一公钥认证记录提取指纹，拒绝客户端命令、其他认证方式和终端。
 */

import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, openSync, readFileSync } from "node:fs";
import { CLI_GATE, SshFingerprintSchema, SshPublicKeySchema } from "@narrative-maestro/shared";

export function sshFingerprint(publicKey: string): string {
  const bytes = Buffer.from(SshPublicKeySchema.parse(publicKey).slice("ssh-ed25519 ".length), "base64");
  return SshFingerprintSchema.parse(
    "SHA256:" + createHash("sha256").update(bytes).digest("base64").slice(0, -1)
  );
}

export function authenticatedKey(argv: readonly string[], env: NodeJS.ProcessEnv): string {
  if (
    argv.length !== 2 ||
    argv[0] !== "-c" ||
    argv[1] !== CLI_GATE ||
    ["SSH_ORIGINAL_COMMAND", "SSH_TTY", "DISPLAY", "SSH_AUTH_SOCK"].some((key) => env[key] !== undefined)
  )
    throw new Error("仅允许固定的无终端入口");
  // OpenSSH 9.6 session.c 在当前登录 uid 下用 mkstemp 创建，auth2.c 每种认证方法写一行。
  const path = env["SSH_USER_AUTH"];
  if (!path || !/^\/tmp\/sshauth\.[A-Za-z0-9]{6,32}$/u.test(path)) throw new Error("无登录信息");
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    if (
      !stat.isFile() ||
      stat.uid !== process.getuid?.() ||
      stat.nlink !== 1 ||
      stat.mode & 0o077 ||
      stat.size > 512
    )
      throw new Error("不能核实登录记录");
    const line = readFileSync(fd, "utf8");
    if (!line.startsWith("publickey ") || !line.endsWith("\n")) throw new Error("仅允许单一专用公钥");
    return sshFingerprint(line.slice("publickey ".length, -1));
  } finally {
    closeSync(fd);
  }
}
