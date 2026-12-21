/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：专用账户的固定登录程序，无子进程、无业务配置，只转接受限套接字与标准流。
 */

import { connect } from "node:net";
import { CLI_GATE, CLI_SOCKET, CLI_LIFETIME_MS, CLI_SHUTDOWN_MS } from "@narrative-maestro/shared";
import { authenticatedKey } from "./authenticated-key.ts";

async function main(): Promise<void> {
  if (
    process.platform !== "linux" ||
    !process.getuid?.() ||
    process.execPath !== CLI_GATE ||
    process.stdin.isTTY ||
    process.stdout.isTTY
  )
    throw new Error("入口未就绪");
  const fingerprint = authenticatedKey(process.argv.slice(2), process.env);
  const socket = connect(CLI_SOCKET);
  const stop = (): void => {
    socket.destroy();
    process.stdin.destroy();
  };
  const deadline = setTimeout(stop, CLI_LIFETIME_MS);
  const fail = (): void => {
    process.exitCode = 1;
    stop();
  };
  const signals = ["SIGHUP", "SIGTERM", "SIGINT"] as const;
  for (const signal of signals) process.once(signal, stop);
  try {
    await new Promise<void>((resolve) => {
      socket.once("error", fail);
      process.stdin.once("error", fail);
      process.stdout.once("error", fail);
      process.stdin.once("end", stop);
      socket.once("close", resolve);
      socket.once("connect", () => {
        // 先完整写入登录身份，再接通远端字节。设备身份永远不由请求帧提供。
        socket.write(fingerprint + "\n");
        socket.pipe(process.stdout);
        process.stdin.pipe(socket);
      });
    });
  } finally {
    clearTimeout(deadline);
    for (const signal of signals) process.off(signal, stop);
    stop();
    setTimeout(() => process.exit(1), CLI_SHUTDOWN_MS).unref();
  }
}
try {
  await main();
} catch {
  process.stderr.write("专用写作入口未接受此连接。\n");
  process.exitCode = 1;
}
