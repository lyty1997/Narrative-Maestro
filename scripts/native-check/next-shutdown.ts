/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：用本次生产构建核实原站在真实 SIGTERM 后的退出约定与回环端口回收。
 */

import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { resolve, join, dirname } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { guard } from "../cross-machine/lab.ts";
import { productionWeb } from "../cross-machine/workbench-stages.ts";
import { live, supervise } from "../cross-machine/workbench-service.ts";
import { reservePort } from "../remote-check/machine.ts";

const cwd = resolve(import.meta.dirname, "../../apps/web");
guard(process.platform === "linux" && existsSync(join(cwd, ".next", "BUILD_ID")));
for (const file of [".env", ".env.local", ".env.production", ".env.production.local"])
  guard(!existsSync(join(cwd, file)));
const port = await reservePort();
const extra = productionWeb(true);
const child = spawn(
  process.execPath,
  ["node_modules/next/dist/bin/next", "start", "--hostname", "127.0.0.1", "--port", String(port)],
  {
    cwd,
    detached: true,
    stdio: "ignore",
    env: { ...extra, PATH: dirname(process.execPath), NEXT_TELEMETRY_DISABLED: "1" }
  }
);
await once(child, "spawn");
const close = supervise(child, port, false, extra);
try {
  const end = performance.now() + 30000;
  for (;;) {
    guard(live(child) && performance.now() < end);
    const response = await fetch("http://127.0.0.1:" + String(port) + "/login", {
      signal: AbortSignal.timeout(5000),
      redirect: "error"
    }).catch(() => undefined);
    if (response) {
      guard(response.status === 200 && (await response.text()).includes("/_next/"));
      break;
    }
    await wait(100);
  }
} finally {
  await close();
}
console.log("生产原站登录页和受控关停核验通过");
