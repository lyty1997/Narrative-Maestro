/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：本机控制台只准备 164 回执身份。不安装服务、不开批、不签名，也不授权候选。
 */
import { statSync } from "node:fs";
import { createInterface } from "node:readline/promises";
import { getAsset, isSea } from "node:sea";
import { fileHash, sameFile } from "../native/files.ts";
import { owner, terminal } from "../remote/system.ts";
import { parseLabRecord } from "./dedicated.ts";
import { guard } from "./lab.ts";
import { preparedWriterIdentity, prepareWriterIdentity } from "./managed-linux-identity.ts";
import { preparationPins, preparationSnapshot, confirmSnapshot } from "./managed-linux-inspect.ts";

const image = "/usr/local/sbin/nm348-writer-prepare";
const parent = "/var/lib";
const interrupted = new AbortController();
let step = "SCOPE";
function progress(current: string) {
  step = current;
}
function stop() {
  interrupted.abort();
}
function local() {
  guard(
    isSea() &&
      process.platform === "linux" &&
      process.arch === "x64" &&
      process.argv.length === 2 &&
      process.getuid?.() === 0 &&
      process.geteuid?.() === 0 &&
      process.getgid?.() === 0 &&
      process.getegid?.() === 0
  );
  terminal();
  interrupted.signal.throwIfAborted();
  progress("IMAGE");
  guard(process.execPath === image);
  for (const dir of ["/usr", "/usr/local", "/usr/local/sbin", "/var", parent]) owner(dir, true);
  const file = owner(image, false, 0, 0, 0o700);
  guard(sameFile(file, statSync("/proc/self/exe")));
  return fileHash(image);
}

async function main() {
  const known = local();
  progress("PINS");
  const config = parseLabRecord(new Uint8Array(getAsset("preparation")), preparationPins);
  const first = preparationSnapshot(config, progress);
  progress("IDENTITY");
  const existing = preparedWriterIdentity(parent);
  console.log("NM348 164 LOCAL ONLY - RECEIPT IDENTITY - NO SERVICE OR AUTHORIZATION");
  console.log("Program SHA256", known);
  console.log(
    "Disabled",
    first.removed,
    "Registrar socket",
    first.registrar ? "PRESENT (untouched)" : "ABSENT"
  );
  console.log("Capacity 80% warning", first.capacity.warnings.join(",") || "none");
  const verify = () => {
    progress("RECHECK");
    guard(local() === known);
    confirmSnapshot(first, preparationSnapshot(config, progress));
    interrupted.signal.throwIfAborted();
    progress("IDENTITY");
  };
  if (existing !== undefined) {
    verify();
    guard(preparedWriterIdentity(parent) === existing);
    console.log("EXISTING writer.pub SHA256", existing);
    return;
  }
  progress("PROMPT");
  const reader = createInterface({ input: process.stdin, output: process.stdout, terminal: true });
  reader.on("SIGINT", stop);
  reader.once("close", stop);
  try {
    const answer = await reader.question(
      "Type IDENTITY 164 to create the local receipt key, or CHECK to finish without changes: ",
      { signal: AbortSignal.any([interrupted.signal, AbortSignal.timeout(120000)]) }
    );
    if (answer === "CHECK") {
      verify();
      guard(preparedWriterIdentity(parent) === undefined);
      console.log("CHECK OK - NO CHANGE");
      return;
    }
    guard(answer === "IDENTITY 164");
  } finally {
    reader.off("SIGINT", stop);
    reader.off("close", stop);
    reader.close();
  }
  const hash = prepareWriterIdentity(parent, verify);
  console.log("PREPARED writer.pub SHA256", hash);
  console.log("Public file: /var/lib/nm348-writer/writer.pub");
  console.log("NO SERVICE, PAIRING CHANGE, OR AUTHORIZATION");
}

process.umask(0o077);
const signals = ["SIGHUP", "SIGINT", "SIGTERM"] as const;
for (const signal of signals) process.on(signal, stop);
try {
  await main();
} catch {
  console.error("NM348 PREPARE BLOCKED " + step + " - PRESERVE CURRENT STATE");
  process.exitCode = 1;
} finally {
  process.stdin.destroy();
  for (const signal of signals) process.off(signal, stop);
}
