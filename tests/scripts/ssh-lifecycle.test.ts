/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：以本地字节流和受控时钟核对 SSH 分帧、取消、超时和回收顺序。
 */

import { ChildProcess, spawn } from "node:child_process";
import { PassThrough } from "node:stream";
import { afterEach, expect, it, vi } from "vitest";
import { CLI_FRAME_BYTES, CLI_REQUEST_MS, CLI_SHUTDOWN_MS } from "@narrative-maestro/shared";
import { closeSsh, exchangeSsh, SshFailure } from "../../scripts/native/ssh.ts";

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
it("真实管道收到完整回执，关闭输入后单独报告子进程的退出码", async () => {
  const child = spawn(process.execPath, ["-e", "process.stdin.pipe(process.stdout); process.exitCode=255"], {
    shell: false,
    stdio: "pipe",
    env: { NODE_ENV: "test" }
  });
  const stopped = vi.fn();
  const session = exchangeSsh(child, new AbortController().signal, stopped);
  try {
    expect((await session.exchange("原回执")).toString()).toBe("原回执");
  } finally {
    await expect(session.close()).rejects.toThrow("255");
  }
  expect(child.exitCode).toBe(255);
  expect(stopped).not.toHaveBeenCalled();
});

it.each(["异常退出", "强制回收"])("已收回执后主动关闭，单独报告%s", async (reason) => {
  vi.useFakeTimers();
  const { child, session, finish, stopped, kill, sent } = streams();
  const response = session.exchange("交稿");
  child.stdout.write("已收到\n");
  expect((await response).toString()).toBe("已收到");
  const closed = session.close();
  if (reason === "强制回收") {
    vi.advanceTimersByTime(CLI_SHUTDOWN_MS);
    expect(kill).toHaveBeenCalledExactlyOnceWith("SIGKILL");
    finish(0);
  } else finish(255);
  await expect(closed).rejects.toThrow(reason);
  const warning = vi.spyOn(console, "error").mockImplementation(() => undefined);
  await expect(closeSsh(session)).resolves.toBeUndefined();
  expect(warning).toHaveBeenCalledExactlyOnceWith(
    expect.stringContaining(reason === "异常退出" ? "255" : reason)
  );
  expect(stopped).not.toHaveBeenCalled();
  expect(sent).toHaveLength(1);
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
    await expect(closed).rejects.toBeInstanceOf(SshFailure);
    expect(vi.getTimerCount()).toBe(0);
  }
);
