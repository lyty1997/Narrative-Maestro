/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：以本地字节流和受控时钟核对 SSH 分帧、取消、超时和回收顺序。
 */

import { ChildProcess } from "node:child_process";
import { PassThrough } from "node:stream";
import { afterEach, expect, it, vi } from "vitest";
import { CLI_FRAME_BYTES, CLI_REQUEST_MS, CLI_SHUTDOWN_MS } from "@narrative-maestro/shared";
import { exchangeSsh, SshFailure } from "../../scripts/native/ssh.ts";

function streams() {
  const child = Object.assign(new ChildProcess(), { stdin: new PassThrough(), stdout: new PassThrough() });
  const signal = new AbortController();
  const stopped = vi.fn(),
    kill = vi.spyOn(child, "kill").mockReturnValue(true);
  const session = exchangeSsh(child, signal.signal, stopped);
  const sent: Buffer[] = [];
  child.stdin.on("data", (b: Buffer) => {
    sent.push(b);
  });
  const finish = (code = 0) => child.emit("close", code, null);
  return { child, signal, stopped, kill, session, finish, sent };
}
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});
it("一次只发一条，跨缓冲的多字节响应保真。正常关闭等待退出且不重复发送", async () => {
  vi.useFakeTimers();
  const { child, session, finish, kill, stopped, sent } = streams();
  const response = session.exchange("单行");
  await expect(session.exchange("第二条")).rejects.toBeInstanceOf(SshFailure);
  const bytes = Buffer.from("原文🌧️\n");
  child.stdout.write(bytes.subarray(0, 2));
  child.stdout.write(bytes.subarray(2));
  expect((await response).toString()).toBe("原文🌧️");
  const closed = session.close();
  expect(child.stdin.writableEnded).toBe(true);
  expect(Buffer.concat(sent).toString()).toBe("单行\n");
  finish();
  await closed;
  await session.close();
  expect(kill).not.toHaveBeenCalled();
  expect(stopped).not.toHaveBeenCalled();
  expect(vi.getTimerCount()).toBe(0);
});
it.each(["取消", "超时", "半帧", "串帧", "超限"])(
  "%s 时只报告一次失败，等待退出后仅强制回收未结束的进程",
  async (kind) => {
    vi.useFakeTimers();
    const { child, signal, session, finish, kill, stopped, sent } = streams();
    const failed = expect(session.exchange("唯一请求")).rejects.toBeInstanceOf(SshFailure);
    if (kind === "半帧") {
      child.stdout.write("{");
      finish(1);
    } else if (kind === "取消") signal.abort();
    else if (kind === "超时") vi.advanceTimersByTime(CLI_REQUEST_MS);
    else if (kind === "超限") child.stdout.write(Buffer.alloc(CLI_FRAME_BYTES + 1));
    else child.stdout.write("{}\n{}\n");
    await failed;
    await expect(session.exchange("不能重投")).rejects.toBeInstanceOf(SshFailure);
    expect(stopped).toHaveBeenCalledTimes(1);
    expect(sent).toHaveLength(1);
    const closed = session.close();
    vi.advanceTimersByTime(CLI_SHUTDOWN_MS - 1);
    expect(kill).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    if (kind !== "半帧") {
      expect(kill).toHaveBeenCalledExactlyOnceWith("SIGKILL");
      finish(1);
    } else expect(kill).not.toHaveBeenCalled();
    await closed;
    expect(vi.getTimerCount()).toBe(0);
  }
);
