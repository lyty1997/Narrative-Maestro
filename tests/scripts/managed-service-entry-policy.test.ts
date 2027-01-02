/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：以合成用户和公钥检查固定入口策略与按正常 EOF 接收单文档的拒绝边界。
 */

import { createHash } from "node:crypto";
import { PassThrough, Readable } from "node:stream";
import { expect, test } from "vitest";
import { writerInstance } from "../../scripts/cross-machine/dedicated.ts";
import { readEntry } from "../../scripts/cross-machine/managed-service-entry-channel.ts";
import { entryInput, entryOutput } from "../../scripts/cross-machine/managed-service-entry-envelope.ts";
import {
  checkEntryLogin,
  checkEntryLine,
  entryLine,
  entryProgram,
  type LoginContext
} from "../../scripts/cross-machine/managed-service-entry-policy.ts";
import { transferHome, transferUser } from "../../scripts/cross-machine/managed-service-transfer-policy.ts";

const bytes = Buffer.concat([
  Buffer.from("0000000b7373682d6564323535313900000020", "hex"),
  Buffer.alloc(32, 5)
]);
const key = "ssh-ed25519 " + bytes.toString("base64");
const pub = Buffer.from(key + " nm348-transfer-164\r\n");
const hash = (input: Buffer) => createHash("sha256").update(input);
const scope = {
  account: transferUser,
  uid: 910,
  source: "192.168.0.163",
  instance: writerInstance,
  port: 22,
  key: hash(pub).digest("hex"),
  fingerprint: "SHA256:" + hash(bytes).digest("base64").replace(/=$/u, "")
} as const;
const env = {
  SSH_CONNECTION: "192.168.0.163 55221 192.168.0.164 22",
  SSH_CLIENT: "192.168.0.163 55221 22",
  HOME: transferHome,
  USER: transferUser,
  LOGNAME: transferUser,
  SHELL: entryProgram
};
const login: LoginContext = {
  uid: 910,
  effective: 910,
  group: 910,
  effectiveGroup: 910,
  groups: [910],
  tty: false,
  args: ["-c", entryProgram],
  directory: transferHome,
  env
};

test("只生成来源受限的单一公钥行，禁用额外选项、注释和错绑定", () => {
  expect(entryLine(scope, pub)).toBe(
    'restrict,from="192.168.0.163/32",command="/usr/local/bin/nm348-transfer" ' + key + "\n"
  );
  for (const raw of [
    Buffer.from(key + "\n"),
    Buffer.concat([pub, pub]),
    Buffer.from("option " + pub.toString()),
    Buffer.from(pub.toString().replace("\r", ""))
  ]) {
    expect(() => entryLine({ ...scope, key: hash(raw).digest("hex") }, raw)).toThrow();
  }
  expect(() => entryLine({ ...scope, fingerprint: "SHA256:" + "A".repeat(43) }, pub)).toThrow();
  expect(() => entryLine({ ...scope, key: "7".repeat(64) }, pub)).toThrow();
});

test("登录时复核唯一公钥行、固定限制及封存原件摘要", () => {
  const line = entryLine(scope, pub);
  expect(() => {
    checkEntryLine(scope, Buffer.from(line));
  }).not.toThrow();
  for (const change of [
    line + line,
    line.slice(9),
    line.replace("/32", "/24"),
    line.replace(entryProgram, "other"),
    line.replace("\n", "\r\n"),
    line + " ",
    line.slice(0, -1)
  ]) {
    expect(() => {
      checkEntryLine(scope, Buffer.from(change));
    }).toThrow();
  }
});

test("仅核准的普通用户和固定无命令会话进入", () => {
  expect(() => {
    checkEntryLogin(scope, login);
  }).not.toThrow();
  for (const bad of [
    { uid: 0 },
    { effective: 0 },
    { group: 0 },
    { effectiveGroup: 0 },
    { groups: [910, 12] },
    { groups: undefined },
    { tty: true },
    { directory: "/" },
    { args: [] },
    { args: ["-c", "anything"] },
    { args: ["-c", entryProgram, "extra"] }
  ]) {
    expect(() => {
      checkEntryLogin(scope, { ...login, ...bad });
    }).toThrow();
  }
  for (const k of [
    "SSH_TTY",
    "SSH_ORIGINAL_COMMAND",
    "SSH_AUTH_SOCK",
    "SSH_AGENT_PID",
    "DISPLAY",
    "ENV",
    "BASH_ENV",
    "NODE_OPTIONS",
    "NODE_PATH",
    "LD_PRELOAD",
    "LD_LIBRARY_PATH",
    "LOGNAME",
    "USER",
    "HOME",
    "SHELL",
    "SSH_CLIENT",
    "SSH_CONNECTION"
  ]) {
    expect(() => {
      checkEntryLogin(scope, { ...login, env: { ...env, [k]: "" } });
    }).toThrow();
  }
  for (const extra of [
    { SSH_CLIENT: "192.168.0.163 55222 22" },
    { SSH_CONNECTION: "192.168.0.163 55221 192.168.0.165 22" },
    { SSH_CONNECTION: "192.168.0.163 55221 192.168.0.164 2200" },
    { SSH_CONNECTION: "192.168.0.166 55221 192.168.0.164 22", SSH_CLIENT: "192.168.0.166 55221 22" },
    { SSH_CONNECTION: "192.168.0.163 65536 192.168.0.164 22", SSH_CLIENT: "192.168.0.163 65536 22" }
  ]) {
    expect(() => {
      checkEntryLogin(scope, { ...login, env: { ...env, ...extra } });
    }).toThrow();
  }
});

const signed = { payload: "{}", signature: "a".repeat(86) };
const message = { native: signed, cross: signed, controller: signed, command: signed };
const raw = Buffer.from(JSON.stringify(message));
test("仅一份 UTF-8 清单，拼接、转义重复、额外命令、目标和错编码全部拒绝", () => {
  const padded = Buffer.concat([raw, Buffer.alloc(65536 - raw.length, 32)]);
  expect(() => {
    entryInput(padded);
  }).not.toThrow();
  for (const bad of [
    Buffer.concat([padded, Buffer.from(" ")]),
    Buffer.concat([raw, raw]),
    Buffer.from('{"n\\u0061tive":' + JSON.stringify(signed) + "," + raw.toString().slice(1)),
    Buffer.from(JSON.stringify({ ...message, path: "anything" })),
    Buffer.from(JSON.stringify({ ...message, cmd: "anything" })),
    Buffer.concat([Buffer.from([239, 187, 191]), raw]),
    Buffer.concat([raw, Buffer.from([0xff])]),
    raw.subarray(0, -1)
  ]) {
    expect(() => {
      entryInput(bad);
    }).toThrow();
  }
  expect(() => entryOutput(raw)).toThrow();
  expect(() => entryOutput(Buffer.from(JSON.stringify({ ...signed, log: "unfiltered" })))).toThrow();
});

test("逐字节至 64 KiB 边界，超限一字节、缺 EOF、中断与空帧均拒绝", async () => {
  const a = new AbortController();
  const read = (chunks: Buffer[]) => readEntry(Readable.from(chunks), a.signal);
  expect(await read([...raw].map((v) => Buffer.from([v])))).toEqual(raw);
  expect((await read([Buffer.alloc(65536)])).length).toBe(65536);
  await expect(read([Buffer.alloc(65536), Buffer.alloc(1)])).rejects.toThrow();
  await expect(read([])).rejects.toThrow();
  const pending = new PassThrough();
  const result = readEntry(pending, a.signal);
  pending.write(raw);
  a.abort();
  await expect(result).rejects.toThrow();
  expect(pending.destroyed).toBe(true);
  const broken = new PassThrough();
  const lost = readEntry(broken, new AbortController().signal);
  broken.write(raw);
  broken.destroy();
  await expect(lost).rejects.toThrow();
});
