/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：E03 准备进程与普通服务账号之间只交换启动输入、移除摘要和本人回收确认。
 */
import { spawn } from "node:child_process";
import { createInterface } from "node:readline/promises";
import { guard } from "./lab.ts";
import { connect } from "node:net";
import { once } from "node:events";
import { peerUid } from "../../apps/api/src/cli/peer.ts";
import { batchSocket, start } from "./batch-policy.ts";

// 每次只有一方可发送一帧。设置和确认之间须等子进程完成设备核验。
export async function receive(stream: AsyncIterable<unknown>, limit: number) {
  let text = "";
  for await (const chunk of stream) {
    guard(Buffer.isBuffer(chunk));
    text += chunk.toString("latin1");
    guard(text.length <= limit);
    if (text.includes("\n")) {
      guard(text.indexOf("\n") === text.length - 1);
      return Buffer.from(text.slice(0, -1), "latin1").toString("utf8");
    }
  }
  throw Error();
}

export async function runBatch(header: unknown, input: string) {
  const job = start.parse(header);
  const socket = connect(batchSocket);
  const closed = new Promise<void>((resolve) => socket.once("close", resolve));
  socket.on("error", () => socket.destroy());
  socket.setTimeout(30 * 60_000, () => socket.destroy());
  try {
    await once(socket, "connect");
    guard((await peerUid(socket)) === 0 && !socket.destroyed);
    socket.write(JSON.stringify(job) + "\n");
    guard((await receive(socket.iterator({ destroyOnReturn: false }), 3)) === "GO");
    socket.write(input + "\n");
    const line = await receive(socket.iterator({ destroyOnReturn: false }), 68);
    guard(/^(?:0|73) [a-f0-9]{64}$/u.test(line));
    const [status, hash] = line.split(" ");
    guard(hash);
    return { status: Number(status), hash };
  } finally {
    socket.destroy();
    await closed;
  }
}
export async function runOrigin(args: string[], input: string, oldHash: string) {
  guard(process.stdin.isTTY);
  const proc = spawn("/usr/bin/sudo", args, { cwd: "/", stdio: ["pipe", "pipe", "inherit"] });
  const stopped = new AbortController();
  const closed = new Promise<number | null>((resolve) =>
    proc.once("close", (status) => {
      stopped.abort();
      resolve(status);
    })
  );
  const cancel = () => {
    stopped.abort();
  };
  proc.on("error", cancel);
  proc.stdin.on("error", cancel);
  try {
    proc.stdin.write(input + "\n");
    const hash = await receive(proc.stdout.iterator({ destroyOnReturn: false }), 65);
    guard(/^[a-f0-9]{64}$/u.test(hash));
    if (hash !== oldHash) {
      const reader = createInterface({ input: process.stdin, output: process.stdout });
      reader.once("close", cancel);
      try {
        for (;;) {
          const answer = await reader.question(
            "After the last PVE remove succeeds, type REMOVED to release this run: ",
            { signal: stopped.signal }
          );
          if (answer === "REMOVED") break;
        }
      } finally {
        reader.close();
      }
    }
    proc.stdin.end(hash + "\n");
    const status = await closed;
    guard(status === 0 || status === 73);
    return { status, hash };
  } finally {
    if (!proc.stdin.writableEnded) proc.stdin.destroy();
    await closed;
  }
}
