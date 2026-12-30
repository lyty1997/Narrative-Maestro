/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：164 本机物理控制台只能核对、封存停用账号或撤回同一原件，没有启用或授权入口。
 */
import { readFileSync, statSync } from "node:fs";
import { createInterface } from "node:readline/promises";
import { getAsset, isSea } from "node:sea";
import { fileHash, sameFile } from "../native/files.ts";
import { owner, terminal } from "../remote/system.ts";
import { parseLabRecord } from "./dedicated.ts";
import { guard } from "./lab.ts";
import { localTransferCheck } from "./managed-service-transfer-account.ts";
import { transferPins, transferUser, requireConsole } from "./managed-service-transfer-policy.ts";

const program = "/usr/local/sbin/nm348-transfer-prepare";
const interrupted = new AbortController();
let step = "SCOPE";
function progress(current: string) {
  step = current;
}
function stop() {
  interrupted.abort();
}
function local() {
  progress("SCOPE");
  guard(
    isSea() &&
      process.platform === "linux" &&
      process.arch === "x64" &&
      process.argv.length === 2 &&
      process.execArgv.length === 0 &&
      process.getuid?.() === 0 &&
      process.geteuid?.() === 0 &&
      process.getgid?.() === 0 &&
      process.getegid?.() === 0
  );
  terminal();
  progress("CONSOLE");
  requireConsole(process.pid, (pid) => readFileSync("/proc/" + String(pid) + "/stat", "utf8"));
  interrupted.signal.throwIfAborted();
  progress("IMAGE");
  guard(process.execPath === program);
  for (const dir of ["/usr", "/usr/local", "/usr/local/sbin", "/var", "/var/lib", "/run"]) owner(dir, true);
  const entry = owner(program, false, 0, 0, 0o700);
  guard(sameFile(entry, statSync("/proc/self/exe")));
  return fileHash(program);
}

async function main() {
  local();
  progress("PINS");
  const pins = parseLabRecord(new Uint8Array(getAsset("transfer")), transferPins);
  const action = localTransferCheck(pins, local, progress);
  console.log("NM348 164 LOCAL CONSOLE - DISABLED ACCOUNT ONLY");
  console.log("Program SHA256", action.image);
  console.log("Source", pins.source, "transfer file SHA256", pins.key);
  console.log("Transfer fingerprint", pins.fingerprint);
  console.log("Writer public SHA256", pins.writer);
  console.log(transferUser, "uid/gid", action.uid, action.existing ? "DISABLED" : "VACANT");
  console.log("No authorized_keys, service, login, command, pairing, or future permission.");
  progress("PROMPT");
  const reader = createInterface({ input: process.stdin, output: process.stdout, terminal: true });
  reader.on("SIGINT", stop);
  reader.once("close", stop);
  let answer: string;
  try {
    answer = await reader.question("Type CHECK for no change, or " + action.phrase + ": ", {
      signal: AbortSignal.any([interrupted.signal, AbortSignal.timeout(120000)])
    });
  } finally {
    reader.off("SIGINT", stop);
    reader.off("close", stop);
    reader.close();
  }
  interrupted.signal.throwIfAborted();
  console.log(action.finish(answer));
}
process.umask(0o077);
const signals = ["SIGHUP", "SIGINT", "SIGTERM"] as const;
for (const signal of signals) process.on(signal, stop);
try {
  await main();
} catch {
  console.error("NM348 TRANSFER BLOCKED " + step + " - PRESERVE CURRENT STATE");
  process.exitCode = 1;
} finally {
  process.stdin.destroy();
  for (const signal of signals) process.off(signal, stop);
}
