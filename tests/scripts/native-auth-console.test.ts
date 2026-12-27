/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：以隔离的终端流核对设备码不回显、取消清理和半行输入处理。
 */

import { PassThrough } from "node:stream";
import { expect, it } from "vitest";
import { readDeviceCode } from "../../scripts/native/auth-console.ts";

class Terminal extends PassThrough {
  isTTY = true;
  isRaw = false;
  setRawMode(on: boolean) {
    this.isRaw = on;
    return this;
  }
}
it("设备码只收第一行，允许退格，之后关闭原始输入", async () => {
  const term = new Terminal();
  const read = readDeviceCode(term, new AbortController().signal);
  expect(term.isRaw).toBe(true);
  term.write("abca\x7fd-");
  term.write("2345\r\nnext\n");
  await expect(read).resolves.toBe("abcd-2345");
  expect(term.isRaw).toBe(false);
  expect(term.listenerCount("data")).toBe(0);
  term.destroy();
});
it.each(["interrupt", "abort", "close", "limit"])(
  "输入中途 %s 都恢复终端且不把短码写到错误",
  async (kind) => {
    const term = new Terminal(),
      controller = new AbortController();
    const read = readDeviceCode(term, controller.signal);
    term.write("123");
    if (kind === "abort") controller.abort();
    if (kind === "close") term.destroy();
    if (kind === "interrupt") term.write("\x03");
    if (kind === "limit") term.write("x".repeat(17));
    await expect(read).rejects.toThrow(/^本次连接已取消$/u);
    expect(term.isRaw).toBe(false);
    expect(term.listenerCount("data")).toBe(0);
    term.destroy();
  }
);
it("管道或已被占用的终端不读短码", () => {
  const term = new Terminal(),
    signal = new AbortController().signal;
  term.isTTY = false;
  expect(() => readDeviceCode(term, signal)).toThrow("本机交互终端");
  term.isTTY = true;
  term.isRaw = true;
  expect(() => readDeviceCode(term, signal)).toThrow("本机交互终端");
  expect(term.listenerCount("data")).toBe(0);
  term.destroy();
});
