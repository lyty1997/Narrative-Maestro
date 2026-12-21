/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：CI 只使用校验通过的固定官方发行包构建，完成后移除临时工具链。
 */

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { win, system } from "./process.ts";

// https://nodejs.org/dist/v26.15.1/SHASUMS256.txt
const release = "node-v26.15.1-" + (win ? "win" : "linux") + "-x64";
const archive = release + (win ? ".zip" : ".tar.xz");
const expected = win
  ? "d2547f11d5f9b9d227c73ae32ce7c47ea9acfdf1fe77421268909c5e0c37de1e"
  : "382e7f8a496c242fcfa2063d23d7904cb5b0629a6cb059e26548f047511e41ae";
const temp = mkdtempSync(join(tmpdir(), "nm-builder-"));
try {
  const response = await fetch("https://nodejs.org/dist/v26.15.1/" + archive, {
    signal: AbortSignal.timeout(120000)
  });
  if (!response.ok) throw new Error("构建运行时下载失败");
  const bytes = Buffer.from(await response.arrayBuffer());
  if (createHash("sha256").update(bytes).digest("hex") !== expected) throw new Error("构建运行时校验失败");
  writeFileSync(join(temp, archive), bytes, { flag: "wx", mode: 0o600 });
  const tar = win ? join(system, "tar.exe") : "/usr/bin/tar";
  const exe = win ? "node.exe" : "bin/node";
  execFileSync(tar, ["-xf", archive, release + "/" + exe, release + "/LICENSE"], {
    cwd: temp,
    stdio: "inherit"
  });
  execFileSync(join(temp, release, exe), [join(import.meta.dirname, "run.ts")], {
    stdio: "inherit",
    timeout: 720000
  });
} finally {
  rmSync(temp, { force: true, recursive: true, maxRetries: 3 });
}
