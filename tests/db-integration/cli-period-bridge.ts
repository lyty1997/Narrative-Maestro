/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：仅在测试打包时将客户端 SSH 交换替换为本次虚构设备的 Unix 套接字。
 */
import { connect } from "node:net";
import { createInterface } from "node:readline";
import type { SshConnection } from "../../scripts/native/ssh.ts";

// 只替换建连方式，保留生产客户端的关闭及错误处理路径。
export { closeSsh } from "../../scripts/native/ssh.ts";

export function connectSsh(): SshConnection {
  const path = process.env["FIXSOCK"],
    fingerprint = process.env["FIXDEVICE"];
  if (!path || !fingerprint) throw new Error("缺少隔离设备");
  const socket = connect(path);
  const lines = createInterface({ input: socket })[Symbol.asyncIterator]();
  socket.write(fingerprint + "\n");
  return {
    async exchange(body) {
      socket.write(body + "\n");
      const line = await lines.next();
      if (line.done) throw new Error("未收到响应");
      return Buffer.from(line.value);
    },
    close() {
      socket.destroy();
      return Promise.resolve();
    }
  };
}
