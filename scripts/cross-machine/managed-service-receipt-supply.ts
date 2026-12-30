/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：在原封存区按本机已核实的原操作收取工作台原件。只发布完整且复核通过的候选，不解包或执行。
 */

import { createHash } from "node:crypto";
import {
  closeSync,
  constants,
  fstatSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  renameSync,
  rmdirSync,
  writeFileSync,
  writeSync
} from "node:fs";
import { join } from "node:path";
import type { Readable } from "node:stream";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { parseLabRecord } from "./dedicated.ts";
import { guard } from "./lab.ts";
import { candidateId, signedLabRecord, verifyLabOperation } from "./lab-admission.ts";
import { entryInput } from "./managed-service-entry-envelope.ts";
import { whileActive } from "./managed-service-pipe-io.ts";
import { servicePaths } from "./managed-service-unit.ts";
import { readSitePolicy, readSiteRelease } from "./managed-site-files.ts";
import { privateDirectory } from "./managed-site-lock.ts";
import { verifyWriterRelease } from "./managed-writer-release.ts";

// 只能由已持有生命周期锁的固定本机组件提供。长度、限额、截止及准入检查均不从传送帧读取。
// 授权给定原件的本机收取与 stage 的选版签收是两个步骤，不能相互替代。
interface LocalSupply {
  readonly command: string;
  readonly bytes: number;
  readonly limit: number;
  readonly signal: AbortSignal;
  check(): void;
  open(): Readable;
}

function flush(path: string) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

async function materialize(fd: number, source: Readable, bytes: number, signal: AbortSignal) {
  const hash = createHash("sha256");
  let length = 0;
  const iterator = source.iterator({ destroyOnReturn: false });
  try {
    for (;;) {
      signal.throwIfAborted();
      const next = await whileActive(signal, iterator.next());
      signal.throwIfAborted();
      if (next.done) break;
      const chunk: unknown = next.value;
      guard(chunk instanceof Uint8Array && chunk.length > 0 && chunk.length <= bytes - length);
      const data = Buffer.from(chunk);
      let written = 0;
      while (written < data.length) {
        const count = writeSync(fd, data, written, data.length - written);
        guard(count > 0);
        written += count;
      }
      hash.update(data);
      length += data.length;
    }
    guard(source.readableEnded && !source.errored && length === bytes && fstatSync(fd).size === bytes);
    return hash.digest("hex");
  } finally {
    if (!source.destroyed) source.destroy();
  }
}

const builds = z.object({ native: signedLabRecord, cross: signedLabRecord });
export async function sealWorkbench(input: Uint8Array, local: LocalSupply) {
  const { signal, command, bytes, limit } = local;
  guard(
    process.platform === "linux" &&
      Number.isSafeInteger(bytes) &&
      Number.isSafeInteger(limit) &&
      bytes > 0 &&
      bytes <= limit
  );
  signal.throwIfAborted();
  entryInput(input);
  const raw = Buffer.from(input);
  const base = servicePaths.base;
  const policy = readSitePolicy(base);
  const op = verifyLabOperation(policy, raw);
  guard(op.action === "stage" && op.commandHash === command);
  const candidate = candidateId(op.claim);
  const store = join(base, "candidates");
  const temporary = join(store, ".incoming");
  const target = join(store, candidate);
  const directory = privateDirectory(store);
  const present = (path: string) => lstatSync(path, { throwIfNoEntry: false }) !== undefined;

  function check() {
    signal.throwIfAborted();
    local.check();
    const current = privateDirectory(store);
    guard(
      current.ino === directory.ino &&
        current.dev === directory.dev &&
        isDeepStrictEqual(readSitePolicy(base), policy)
    );
    signal.throwIfAborted();
  }
  function result(fresh: boolean) {
    check();
    const release = readSiteRelease(base, policy, candidate);
    guard(lstatSync(join(target, "workbench")).size === bytes);
    guard(verifyWriterRelease(policy, raw, release) === candidate);
    check();
    return { candidate, fresh };
  }

  check();
  // 上次中断、并发收件或未知现场都不能由新请求清空。重查已有原件也不再消费输入。
  guard(!present(temporary));
  if (present(target)) return result(false);
  mkdirSync(temporary, { mode: 0o700 });
  // 保留与封存区相同的布局，发布前后都使用选版时的实物读取逻辑。
  const staging = join(temporary, "candidates");
  const bundle = join(staging, candidate);
  mkdirSync(staging, { mode: 0o700 });
  mkdirSync(bundle, { mode: 0o700 });
  const holder = privateDirectory(bundle);
  flush(staging);
  flush(temporary);
  flush(store);
  const file = join(bundle, "workbench");
  const fd = openSync(
    file,
    constants.O_CREAT | constants.O_WRONLY | constants.O_EXCL | constants.O_NOFOLLOW,
    0o400
  );
  try {
    check();
    guard((await materialize(fd, local.open(), bytes, signal)) === op.workbench);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  check();
  const loaded = privateDirectory(bundle);
  guard(holder.dev === loaded.dev && holder.ino === loaded.ino);
  const signed = parseLabRecord(raw, builds);
  for (const key of ["native", "cross"] as const)
    writeFileSync(join(bundle, key + ".json"), JSON.stringify(signed[key]), {
      flag: "wx",
      mode: 0o400,
      flush: true
    });
  flush(bundle);
  guard(verifyWriterRelease(policy, raw, readSiteRelease(temporary, policy, candidate)) === candidate);
  check();
  const ready = privateDirectory(bundle);
  guard(
    ready.dev === holder.dev &&
      ready.ino === holder.ino &&
      readdirSync(temporary).length === 1 &&
      readdirSync(staging).length === 1 &&
      !present(target)
  );
  renameSync(bundle, target);
  flush(staging);
  flush(store);
  // 只收回这次创建且已经为空的两个壳目录，不做递归清理。
  rmdirSync(staging);
  rmdirSync(temporary);
  flush(store);
  return result(true);
}
