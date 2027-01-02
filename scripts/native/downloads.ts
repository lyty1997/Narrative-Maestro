/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：构建与验收共用按版本和摘要锁定的运行时，下载和解包限于一次性工作目录。
 */

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

const maxBytes = 300 * 1024 * 1024;
async function bounded(response: Response, name: string): Promise<Buffer> {
  const reader = response.body?.getReader();
  if (!reader) throw new Error(name + " 下载为空");
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const next = await reader.read();
    if (next.done) return Buffer.concat(chunks, total);
    total += next.value.length;
    if (total > maxBytes) {
      await reader.cancel();
      throw new Error(name + " 下载过大");
    }
    chunks.push(next.value);
  }
}

export async function download(dir: string, name: string, url: string, expected: string): Promise<void> {
  for (let attempt = 1; ; attempt++) {
    let bytes: Buffer;
    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(600_000) });
      if (!response.ok || Number(response.headers.get("content-length")) > maxBytes) {
        await response.body?.cancel();
        throw new Error(name + (response.ok ? " 下载过大" : " 下载失败 " + String(response.status)));
      }
      bytes = await bounded(response, name);
    } catch (cause) {
      if (attempt >= 3) throw cause;
      await delay(attempt * 3000);
      continue;
    }
    if (
      createHash(expected.length === 128 ? "sha512" : "sha256")
        .update(bytes)
        .digest("hex") !== expected
    )
      throw new Error(name + " 校验失败");
    writeFileSync(join(dir, name), bytes, { flag: "wx", mode: 0o600 });
    return;
  }
}
export function unpack(dir: string, archive: string, ...files: string[]): void {
  const win = process.platform === "win32";
  const systemRoot = process.env["SystemRoot"];
  if (win && !systemRoot) throw new Error("缺少 Windows 系统目录");
  // Linux 系统 tar 不支持 ZIP。只从已验摘要的发行包解出指定文件。
  const zip = !win && archive.endsWith(".zip");
  const tar = win ? join(systemRoot ?? "", "System32", "tar.exe") : "/usr/bin/tar";
  execFileSync(zip ? "/usr/bin/unzip" : tar, zip ? ["-qn", archive, ...files] : ["-xf", archive, ...files], {
    cwd: dir,
    stdio: "inherit",
    timeout: 120000
  });
}

// https://nodejs.org/dist/v26.15.1/SHASUMS256.txt
export const runtime = "26.15.1";
export async function runtimeFor(dir: string, windows: boolean): Promise<string> {
  const release = "node-v" + runtime + "-" + (windows ? "win" : "linux") + "-x64";
  const archive = release + (windows ? ".zip" : ".tar.xz");
  const expected = windows
    ? "d2547f11d5f9b9d227c73ae32ce7c47ea9acfdf1fe77421268909c5e0c37de1e"
    : "382e7f8a496c242fcfa2063d23d7904cb5b0629a6cb059e26548f047511e41ae";
  await download(dir, archive, "https://nodejs.org/dist/v" + runtime + "/" + archive, expected);
  const exe = windows ? "node.exe" : "bin/node";
  unpack(dir, archive, release + "/" + exe, release + "/LICENSE");
  return join(dir, release, exe);
}
