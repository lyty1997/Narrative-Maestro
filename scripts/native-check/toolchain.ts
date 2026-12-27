/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：CI 只使用校验通过的固定官方发行包构建，完成后移除临时工具链。
 */

import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { win } from "./process.ts";
import { runtimeFor } from "../native/downloads.ts";

const remote = process.argv[2] === "--remote";
const writer = process.argv[2] === "--writer";
if (
  process.argv.length !== (remote || writer ? 3 : 2) ||
  (remote && !win) ||
  (writer && process.platform !== "linux")
)
  throw new Error("请在 Windows 运行 --remote，或在 Linux 运行 --writer");
const temp = mkdtempSync(join(tmpdir(), "nm-builder-"));
try {
  const exe = await runtimeFor(temp, win);
  if (win && !remote) {
    // 与原生包使用同一版 Windows 运行时。只改测试进程中的时间，不碰系统时钟或本人凭据。
    const root = join(import.meta.dirname, "../..");
    execFileSync(
      exe,
      [
        join(root, "node_modules/vitest/vitest.mjs"),
        "run",
        "tests/scripts/native-reminder",
        "--reporter=verbose"
      ],
      {
        cwd: root,
        stdio: "inherit",
        timeout: 120000
      }
    );
  }
  execFileSync(exe, [join(import.meta.dirname, "run.ts"), ...process.argv.slice(2)], {
    stdio: "inherit",
    timeout: remote || writer ? 2700000 : 720000
  });
} finally {
  rmSync(temp, { force: true, recursive: true, maxRetries: 3 });
}
