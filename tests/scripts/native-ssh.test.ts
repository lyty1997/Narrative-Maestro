/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：用临时公钥验证管理员预选目标的严格登记和往返。
 */

import { it, expect } from "vitest";
import { z } from "zod";
import { readResponse } from "../../scripts/maestro/transport.ts";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { randomBytes, generateKeyPairSync } from "node:crypto";
import { join } from "node:path";
import {
  target,
  manifest,
  digest,
  installPath,
  encode,
  decode,
  client,
  notice
} from "../../scripts/native/package.ts";
import { authorizedKey } from "../../scripts/remote/restrictions.ts";
import { authenticatedKey, sshFingerprint } from "../../scripts/remote/authenticated-key.ts";
import { sshArgs, knownHost, hostAlias, connectionFiles, sshEnvironment } from "../../scripts/native/ssh.ts";
import { CLI_GATE, SshTargetSchema, createUuidV7 } from "@narrative-maestro/shared";
const prefix = Buffer.from("0000000b7373682d6564323535313900000020", "hex");
const ssh =
  "ssh-ed25519 " +
  Buffer.concat([
    prefix,
    generateKeyPairSync("ed25519").publicKey.export({ type: "spki", format: "der" }).subarray(-32)
  ]).toString("base64");
const pinned = {
  kind: "ssh",
  device_id: createUuidV7(),
  name: "隔离书房",
  host: "127.0.0.1",
  port: 32222,
  account: "nm-writer",
  host_key: ssh
};
it("管理员固定的连接可登记，为客户端保留同一目标", () => {
  const root = join("/tmp", "预设 用户");
  const checked = target.safeParse(pinned);
  expect(checked.success).toBe(true);
  if (!checked.success) return;
  const original = {
    path: installPath(root, "1.0.0"),
    package: manifest.parse({
      version: "1.0.0",
      platform: process.platform,
      arch: process.arch,
      protocol: 2,
      files: { [client]: digest("client"), [notice]: digest("notice") }
    }),
    entry: { entry_id: createUuidV7(), assistant: "codex" as const, target: checked.data }
  };
  expect(decode(encode(original), root)).toEqual(original);
});
it("明确拒绝增加选项、未知主机、无公钥和任意命令", () => {
  for (const change of [
    { args: [] },
    { host: "" },
    { host_key: "" },
    { command: "未登记" },
    { path: "未知路径" },
    { port: 0 },
    { account: "root" }
  ])
    expect(target.safeParse({ ...pinned, ...change }).success).toBe(false);
});
it("只选择管理员登记的主机、非交互的系统身份和相对专用文件，无远端参数", () => {
  const target = SshTargetSchema.parse(pinned);
  expect(knownHost(target)).toBe(hostAlias + " " + ssh + "\n");
  const args = sshArgs(target);
  expect(args.slice(0, 3)).toEqual(["-F", "none", "-T"]);
  expect(args.slice(-8)).toEqual(["-i", "identity", "-p", "32222", "-l", "nm-writer", "--", "127.0.0.1"]);
  for (const option of [
    "UserKnownHostsFile=known_hosts",
    "StrictHostKeyChecking=yes",
    "IdentityAgent=none",
    "BatchMode=yes",
    "ClearAllForwardings=yes",
    "ControlMaster=no",
    "UpdateHostKeys=no",
    "HostKeyAlgorithms=ssh-ed25519"
  ])
    expect(args).toContain(option);
  expect(authorizedKey(ssh)).toBe('restrict,command="' + CLI_GATE + '" ' + ssh + "\n");
  for (const value of ["-T", " user", "127.0.0.1:2222", "x\n", "x%h", "@myhost", "1.2.345.67"])
    expect(() => sshArgs({ ...target, host: value })).toThrow();
});
it("Windows 的两个 OpenSSH 程序都要能初始化系统路径，不携带用户搜索路径或代理", () => {
  expect(sshEnvironment("win32")).toEqual({
    NODE_ENV: "production",
    SystemRoot: "C:\\Windows",
    ProgramData: "C:\\ProgramData"
  });
  expect(sshEnvironment("linux")).toEqual({ NODE_ENV: "production" });
});
const linux = it.runIf(process.platform === "linux");
linux("只解析登录用户独占的 OpenSSH 单行认证记录，拒绝附加环境、其他认证和多个公钥", () => {
  const path = "/tmp/sshauth." + randomBytes(14).toString("hex");
  const content = "publickey " + ssh + "\n";
  const argv = ["-c", CLI_GATE];
  const env = { NODE_ENV: "test", SSH_USER_AUTH: path } as const;
  writeFileSync(path, content, { mode: 0o600, flag: "wx" });
  try {
    expect(authenticatedKey(argv, env)).toBe(sshFingerprint(ssh));
    for (const name of ["SSH_ORIGINAL_COMMAND", "SSH_TTY", "DISPLAY", "SSH_AUTH_SOCK"])
      expect(() => authenticatedKey(argv, { ...env, [name]: "" })).toThrow();
    for (const args of [[], [CLI_GATE], ["-c", ""], [...argv, "sftp"]])
      expect(() => authenticatedKey(args, env)).toThrow();
    for (const other of [
      content + content,
      content.trim(),
      "password\n",
      "publickey " + ssh + " extra\n",
      "",
      content.repeat(8)
    ]) {
      writeFileSync(path, other);
      expect(() => authenticatedKey(argv, env)).toThrow();
    }
    writeFileSync(path, content);
    chmodSync(path, 0o644);
    expect(() => authenticatedKey(argv, env)).toThrow();
  } finally {
    unlinkSync(path);
  }
});
linux("专用身份不可由链接或共享文件代替，文件中的信任必须与登记一致", () => {
  const root = mkdtempSync(join(tmpdir(), "nm-pinned-"));
  const t = SshTargetSchema.parse(pinned),
    folder = join(root, "devices", t.device_id);
  const key = join(folder, "identity"),
    trust = join(folder, "known_hosts");
  try {
    mkdirSync(folder, { recursive: true, mode: 0o700 });
    writeFileSync(key, "fixture", { mode: 0o600 });
    const connect = () => connectionFiles(root, t);
    expect(connect).toThrow();
    writeFileSync(trust, knownHost(t), { mode: 0o600 });
    expect(connect()).toBe(folder);
    writeFileSync(trust, knownHost(t).replace(hostAlias, "other"));
    expect(connect).toThrow();
    writeFileSync(trust, knownHost(t));
    chmodSync(key, 0o644);
    expect(connect).toThrow();
    unlinkSync(key);
    symlinkSync(trust, key);
    expect(connect).toThrow();
  } finally {
    rmSync(root, { recursive: true });
  }
});
it("SSH 成功和失败响应在解析前同样受操作大小限制，错误不能回显附加内容", () => {
  const error = Buffer.from(
    JSON.stringify({
      error_code: "cli.grant_invalid",
      trace_id: createUuidV7(),
      request_id: createUuidV7(),
      params: { text: "仅本机保留" }
    })
  );
  const schema = z.strictObject({ data: z.literal("ok") });
  expect(readResponse(error, schema, { limit: error.length })).toEqual({ error_code: "cli.grant_invalid" });
  expect(() => readResponse(error, schema, { limit: error.length - 1 })).toThrow("响应过大");
  expect(() => readResponse(Buffer.from([0xff, 0xff]), schema, { limit: 1 })).toThrow("响应过大");
});
