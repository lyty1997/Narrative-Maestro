/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：只监督受管批次自己的服务进程组，区分暂停时停止接单与事务释放后的正常退出。
 */

import type { ChildProcess } from "node:child_process";
import { once } from "node:events";
import { createConnection, createServer } from "node:net";
import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";
import { guard } from "./lab.ts";

export async function free(port: number) {
  const server = createServer();
  server.listen(port, "127.0.0.1");
  await once(server, "listening");
  await new Promise<void>((resolve, reject) => {
    server.close((e) => {
      if (e) reject(e);
      else resolve();
    });
  });
}
export function live(proc: ChildProcess) {
  return proc.exitCode === null && proc.signalCode === null;
}

// 锁定版 next start 在 SIGTERM 清理完成后主动 exit(143)，API 正常排空则 exit(0)。
// 不能把相同数字用于另一个服务，也不能把未请求退出或直接死于信号视为清理完成。
type Shutdown = "running" | "requested" | "forced";
export function verifyExit(
  proc: Pick<ChildProcess, "exitCode" | "signalCode">,
  api: boolean,
  shutdown: Shutdown
) {
  guard(shutdown === "requested" && proc.signalCode === null && proc.exitCode === (api ? 0 : 143));
}

// 回收凭证已往返后，服务退出仍可能失败。保留原失败阶段，除非收尾本身也出错。
export async function closeServices(
  api: (() => Promise<void>) | undefined,
  web: () => Promise<void>,
  failed: (step: "api-stop" | "web-stop") => void
) {
  async function stop(service: () => Promise<void>, step: "api-stop" | "web-stop") {
    try {
      await service();
    } catch (error) {
      failed(step);
      throw error;
    }
  }
  try {
    if (api) await stop(api, "api-stop");
  } finally {
    await stop(web, "web-stop");
  }
}

async function accepting(port: number) {
  const socket = createConnection({ host: "127.0.0.1", port, signal: AbortSignal.timeout(1000) });
  try {
    await once(socket, "connect");
    return true;
  } catch (error) {
    if (error instanceof Error && "code" in error) {
      if (error.code === "ECONNREFUSED") return false;
      // 关停时已进入接受队列的探针可能被重置。重置不证明停止接单，仍需在原期限内确认拒绝。
      if (error.code === "ECONNRESET") return true;
    }
    throw error;
  } finally {
    socket.destroy();
  }
}

export function supervise(proc: ChildProcess, port: number, api: boolean, extra: NodeJS.ProcessEnv) {
  const pid = z.int().min(2).parse(proc.pid);
  let shutdown: Shutdown = "running";
  function terminate() {
    guard(live(proc) && shutdown === "running");
    process.kill(-pid, "SIGTERM");
    shutdown = "requested";
  }
  async function stopWriter() {
    guard(api && extra.NODE_ENV === "test" && extra["LLM_PROVIDER"] === "mock");
    terminate();
    // API 将停止接单和取消 Writer 放在同一同步关停回调中。只等新连接被拒，
    // 不等依赖解锁的退出；取消是否真正生效另由重启后的幂等记录和章节状态裁定。
    const end = performance.now() + 5000;
    while (await accepting(port)) {
      guard(live(proc) && performance.now() < end);
      await delay(50);
    }
    guard(live(proc) && performance.now() < end);
  }
  async function close() {
    // 仅收回本轮新建的服务进程组。异常退出或强制回收不能签收本阶段。
    if (live(proc)) {
      if (shutdown === "running") terminate();
      const until = performance.now() + (api ? 46000 : 10000);
      while (live(proc) && performance.now() < until) await delay(100);
      if (live(proc)) {
        shutdown = "forced";
        process.kill(-pid, "SIGKILL");
        await once(proc, "exit", { signal: AbortSignal.timeout(5000) });
      }
    }
    await free(port);
    verifyExit(proc, api, shutdown);
  }
  return Object.assign(close, { stopWriter });
}
