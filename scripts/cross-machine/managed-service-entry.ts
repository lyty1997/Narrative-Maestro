/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：专机传送账号的固定登录程序，只对本轮既有清单做一次受限请求，失败时不输出任何资料。
 */

import { statSync } from "node:fs";
import { getAsset, isSea } from "node:sea";
import { checkedBytes, sameFile } from "../native/files.ts";
import { owner, rootText } from "../remote/system.ts";
import { watchTermination } from "./batch-lifetime.ts";
import { parseLabRecord } from "./dedicated.ts";
import { guard } from "./lab.ts";
import { readEntry, submitEntry } from "./managed-service-entry-channel.ts";
import { entryDevice } from "./managed-service-entry-address.ts";
import {
  checkEntryLogin,
  checkEntryLine,
  entryProgram,
  entryScope,
  type EntryScope
} from "./managed-service-entry-policy.ts";
import { transferHome } from "./managed-service-transfer-policy.ts";

function local(scope: EntryScope) {
  checkEntryLogin(scope, {
    uid: process.getuid?.(),
    effective: process.geteuid?.(),
    group: process.getgid?.(),
    effectiveGroup: process.getegid?.(),
    groups: process.getgroups?.(),
    args: process.argv.slice(2),
    tty: [process.stdin.isTTY, process.stdout.isTTY, process.stderr.isTTY].some(Boolean),
    directory: process.cwd(),
    env: process.env
  });
  guard(process.execPath === entryProgram && process.execArgv.length === 0);
  for (const path of ["/usr", "/usr/local", "/usr/local/bin", "/var", "/var/lib"]) owner(path, true);
  const file = owner(entryProgram, false, 0, 0, 0o555);
  guard(sameFile(file, statSync("/proc/self/exe")));
  guard(rootText("/etc/machine-id").trim() === scope.instance.replaceAll("-", ""));
  owner(transferHome, true, 0, scope.uid, 0o710);
  owner(transferHome + "/.ssh", true, 0, scope.uid, 0o710);
  const keys = transferHome + "/.ssh/authorized_keys";
  const before = owner(keys, false, 0, scope.uid, 0o440);
  checkEntryLine(scope, checkedBytes(keys, 512));
  guard(sameFile(before, owner(keys, false, 0, scope.uid, 0o440)));
  return entryDevice(scope);
}
async function run() {
  guard(isSea() && process.platform === "linux" && process.arch === "x64");
  const scope = parseLabRecord(new Uint8Array(getAsset("entry")), entryScope);
  const original = local(scope);
  function recheck() {
    const current = local(scope);
    guard(
      current.dev === original.dev && current.ino === original.ino && current.ctimeMs === original.ctimeMs
    );
  }
  const stopped = new AbortController();
  const signal = AbortSignal.any([stopped.signal, AbortSignal.timeout(30000)]);
  const unwatch = watchTermination(stopped, process.stdin);
  const abort = () => {
    stopped.abort();
  };
  const cancel = () => {
    process.stdout.destroy();
  };
  process.stdout.on("error", abort);
  signal.addEventListener("abort", cancel, { once: true });
  try {
    const input = await readEntry(process.stdin, signal);
    recheck();
    const output = await submitEntry(input, signal);
    recheck();
    signal.throwIfAborted();
    await new Promise<void>((resolve, reject) => {
      process.stdout.write(output, (error) => {
        if (error) reject(error);
        else resolve();
      });
    });
    signal.throwIfAborted();
  } finally {
    unwatch();
    signal.removeEventListener("abort", cancel);
  }
}
void run().catch(() => {
  process.exitCode = 1;
  process.stdin.destroy();
});
