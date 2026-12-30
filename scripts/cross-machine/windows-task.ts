/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：只在 168 固定普通任务中启动已核准的双机业务或回收，无外部命令和路径参数。
 */
import { readFileSync } from "node:fs";
import { userInfo } from "node:os";
import { join } from "node:path";
import { base } from "./desktop.ts";
import { checkBatchIdentity } from "./desktop-background.ts";
import { guard } from "./lab.ts";
import { desktopTask } from "./managed-task.ts";

try {
  guard(process.platform === "win32" && process.argv.length === 2);
  guard(process.execPath === join(base, "managed", "runtime", "node.exe"));
  guard(process.cwd() === join(base, "managed", "runtime"));
  const pin = readFileSync(0, "utf8");
  guard(/^[0-9a-f]{64}$/u.test(pin));
  const user = userInfo().username;
  const sid = checkBatchIdentity(user);
  const job = desktopTask(base, user, sid, pin);
  // 仅在此测试进程内复用原来两个单次入口，不启动命令解释器，也不接受调用方传来的参数。
  process.argv.push(job.run, user);
  if (job.action === "start") {
    process.argv.push(job.build, String(job.round), "--managed-workbench");
    await import("./windows-live.ts");
  } else {
    process.argv.push("--managed-workbench");
    await import("./windows-clean.ts");
  }
} catch {
  process.exitCode = 36;
}
