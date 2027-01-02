/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：把停用原件、固定登录程序及唯一受限行纳入同一核准摘要。停用与运行各自只接受一种完整现场。
 */

import { lstatSync, readdirSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { checkedBytes, fileHash, inspect } from "../native/files.ts";
import { digest } from "../native/package.ts";
import { command, manual, owner, rootText, serviceUser, unusedLogin, binary } from "../remote/system.ts";
import { parseLabRecord, writerAddress } from "./dedicated.ts";
import { guard } from "./lab.ts";
import {
  entryLine,
  entryProgram,
  entryScope,
  entrySocket,
  type EntryScope
} from "./managed-service-entry-policy.ts";
import {
  disabledTransfer,
  publicFile,
  transferLock,
  transferPublic
} from "./managed-service-transfer-inspect.ts";
import {
  transferHome,
  transferPins,
  transferReceipt,
  transferUser,
  checkSubIds,
  inspectTransferPolicy
} from "./managed-service-transfer-policy.ts";
import { readTransfer, sameTransfer } from "./managed-service-transfer-store.ts";

const prepareProgram = "/usr/local/sbin/nm348-transfer-prepare";
const directory = transferHome + "/.ssh";
const authorized = directory + "/authorized_keys";
const receipt = transferHome + "/disabled.json";
const pub = transferHome + "/" + publicFile;
const hash = z.hash("sha256");
// 仅装入固定管理程序。prepare 仍必须是旧封存中同一程序，不得用新构建替换。
export const entryPins = z.strictObject({
  pins: transferPins,
  prepare: hash,
  entry: hash,
  uid: entryScope.shape.uid,
  port: entryScope.shape.port
});
type Pins = z.infer<typeof entryPins>;
type State = "disabled" | "active";

export function matchEntry(
  original: Buffer,
  expected: Pins,
  policy: string,
  publicKey: Buffer,
  dir: { dev: bigint; ino: bigint }
) {
  const { pins, prepare, uid, port, entry } = entryPins.parse(expected);
  const saved = parseLabRecord(original, transferReceipt);
  guard(original.equals(Buffer.from(JSON.stringify(saved) + "\n")));
  const { account, instance, source, key, fingerprint, writer, image, volume, inode } = saved;
  guard(
    prepare === image &&
      saved.uid === uid &&
      saved.policy === policy &&
      key === pins.key &&
      source === pins.source &&
      fingerprint === pins.fingerprint &&
      writer === pins.writer
  );
  guard(String(dir.dev) === volume && String(dir.ino) === inode);
  const scope = entryScope.parse({ account, instance, source, key, fingerprint, uid, port });
  const line = entryLine(scope, publicKey);
  guard(new Set([entry, prepare, writer, key]).size === 4);
  return {
    scope,
    line,
    tag: saved.tag,
    binding: digest(JSON.stringify([digest(original), entry, entryProgram, port, digest(line)]))
  };
}

function liveAccount(scope: EntryScope, tag: string) {
  const { uid } = scope;
  const row = [transferUser, "x", uid, uid, tag, transferHome, entryProgram].join(":");
  const group = transferUser + ":x:" + String(uid) + ":";
  for (const user of [transferUser, String(uid)]) {
    guard(command("/usr/bin/getent", ["passwd", user], manual) === row);
    guard(command("/usr/bin/getent", ["group", user], manual) === group);
  }
  guard(command("/usr/bin/id", ["-G", transferUser], manual) === String(uid));
  const fields = command("/usr/bin/passwd", ["-S", transferUser], manual).split(/\s+/u);
  guard(fields.length === 7 && fields[0] === transferUser && fields[1] === "L");
  const lines = command("/usr/bin/chage", ["-l", transferUser], manual)
    .split("\n")
    .filter((s) => s.startsWith("Account expires"));
  guard(lines.length === 1 && /^Account expires\s*:\s*never$/u.test(lines[0] ?? ""));
  for (const path of ["/etc/subuid", "/etc/subgid"]) checkSubIds(rootText(path), uid);
}

function checkFiles(dir: string, files: string[]) {
  guard(isDeepStrictEqual(readdirSync(dir).sort(), files.sort()));
}
function liveKeys(uid: number, line: string) {
  owner(directory, true, 0, uid, 0o710);
  checkFiles(directory, ["authorized_keys"]);
  guard(rootText(authorized, uid, 0o440) === line);
  checkFiles(transferHome, [publicFile, "disabled.json", ".ssh"]);
}

function fixedImage(path: string, mode: number, expected: string) {
  const witness = () => {
    owner(path, false, 0, 0, mode);
    const b = lstatSync(path, { bigint: true });
    return [b.dev, b.ino, b.ctimeNs, b.size];
  };
  const first = witness();
  const verify = (full = false) => {
    guard(isDeepStrictEqual(witness(), first));
    if (full) {
      guard(fileHash(path) === expected);
      guard(isDeepStrictEqual(witness(), first));
    }
  };
  verify(true);
  return verify;
}

// 首次核准与停用回读使用 disabled，系统服务只能使用 active。只测量，不改账号、目录或 SSH。
export function inspectEntry(input: Pins, mode: State) {
  const declared = entryPins.parse(input);
  const { uid, port, pins } = declared;
  function paths() {
    for (const p of ["/usr", "/usr/local", "/usr/local/bin", "/usr/local/sbin", "/var", "/var/lib"])
      owner(p, true);
    guard(!inspect(transferLock));
  }
  paths();
  const prepare = fixedImage(prepareProgram, 0o700, declared.prepare);
  const entry = fixedImage(entryProgram, 0o555, declared.entry);
  function measure() {
    paths();
    prepare();
    entry();
    const location = [
      "user=" + transferUser,
      "host=" + pins.source,
      "addr=" + pins.source,
      "laddr=" + writerAddress,
      "lport=" + String(port)
    ].join(",");
    const policy = inspectTransferPolicy(command(binary, ["-T", "-C", location], manual));
    const active = mode === "active";
    const folder = () => owner(transferHome, true, 0, active ? uid : 0, active ? 0o710 : 0o700);
    const start = folder();
    owner(receipt, false, 0, 0, 0o400);
    const raw = checkedBytes(receipt, 2048);
    const match = matchEntry(
      raw,
      declared,
      policy,
      transferPublic(pub, pins, true),
      lstatSync(transferHome, { bigint: true })
    );
    if (active) {
      liveAccount(match.scope, match.tag);
      liveKeys(uid, match.line);
    } else {
      guard(!inspect(entrySocket));
      const plan = { pins, image: declared.prepare, policy };
      const old = readTransfer(plan);
      guard(old?.binding.uid === uid);
      disabledTransfer(old.binding);
      sameTransfer(plan, old);
    }
    const final = folder();
    guard(start.dev === final.dev && start.ino === final.ino && start.ctimeMs === final.ctimeMs);
    guard(!inspect(transferLock));
    return { scope: match.scope, binding: match.binding };
  }
  const first = measure();
  function checked() {
    guard(isDeepStrictEqual(first, measure()));
    return first;
  }
  return {
    binding: () => checked().binding,
    scope: () => Object.freeze({ ...checked().scope }),
    // 只能在控制台已核实两端停止、收尾证据、服务及账本后调用。不能单凭空套接字撤回。
    quiet(expected: string) {
      guard(!inspect(entrySocket) && checked().binding === expected);
      prepare(true);
      entry(true);
      unusedLogin(serviceUser(transferUser), uid);
      guard(!inspect(entrySocket) && checked().binding === expected);
    }
  };
}
