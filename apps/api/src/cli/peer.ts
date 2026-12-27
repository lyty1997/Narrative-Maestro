/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：在已连接的 Linux 套接字上读取内核凭据，保留全部请求字节给协议解析。
 */

import { spawn } from "node:child_process";
import type { Socket } from "node:net";
import { CLI_SHUTDOWN_MS } from "@narrative-maestro/shared";

// node:net 未提供 SO_PEERCRED。只传已暂停的套接字副本，不传应用环境、路径或用户数据。
// 这里使用 Linux Python 标准库读取 ucred 的 uid，不从传输字节或文件权限猜测对端。
const readPeer = [
  "import socket,struct",
  "with socket.socket(fileno=3) as peer:",
  "    print(struct.unpack('iII',peer.getsockopt(socket.SOL_SOCKET,socket.SO_PEERCRED,12))[1])"
].join("\n");

export function peerUid(socket: Socket): Promise<number | undefined> {
  return new Promise((resolve) => {
    const child = spawn("/usr/bin/python3", ["-I", "-S", "-c", readPeer], {
      env: { NODE_ENV: "production" },
      cwd: "/",
      stdio: ["ignore", "pipe", "ignore", socket],
      shell: false,
      timeout: CLI_SHUTDOWN_MS,
      killSignal: "SIGKILL"
    });
    const stop = (): void => {
      child.kill("SIGKILL");
    };
    socket.once("close", stop);
    let result = "";
    child.stdout?.on("data", (b: Buffer) => {
      result += b.toString("utf8");
      if (result.length > 16) stop();
    });
    child.stdout?.on("error", stop);
    let failed = false;
    child.on("error", () => {
      failed = true;
    });
    child.once("close", (code) => {
      socket.off("close", stop);
      const valid = !failed && !socket.destroyed && code === 0 && /^(?:0|[1-9]\d{0,9})\n$/u.test(result);
      resolve(valid ? Number(result) : undefined);
    });
  });
}
