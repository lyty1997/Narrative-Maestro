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
import { runtimeFor } from "./downloads.ts";

const remote = process.argv[2] === "--remote";
if (process.argv.length !== (remote ? 3 : 2) || (remote && !win))
  throw new Error("跨机原生验收仅在隔离 Windows 环境运行");
const temp = mkdtempSync(join(tmpdir(), "nm-builder-"));
try {
  const exe = await runtimeFor(temp, win);
  execFileSync(exe, [join(import.meta.dirname, "run.ts"), ...process.argv.slice(2)], {
    stdio: "inherit",
    timeout: remote ? 2700000 : 720000
  });
} finally {
  rmSync(temp, { force: true, recursive: true, maxRetries: 3 });
}
