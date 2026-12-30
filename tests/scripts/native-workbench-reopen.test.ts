/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：驱动管理窗口的实际动作入口，核对普通开页、失联重开和旧来源回收。
 */
import { EventEmitter } from "node:events";
import type * as Child from "node:child_process";
import type * as Files from "../../scripts/native/files.ts";
import { PassThrough } from "node:stream";
import { expect, it, vi } from "vitest";
import { manageDesktop } from "../../scripts/native/desktop-home.ts";
import type { DesktopAction } from "../../scripts/native/desktop.ts";
import type { Registration } from "../../scripts/native/package.ts";

const fake = vi.hoisted(() => ({
  launch: vi.fn(),
  verify: vi.fn(),
  ui: vi.fn<(mode: string, act: DesktopAction) => Promise<number>>()
}));
vi.mock("../../scripts/native/desktop.ts", () => ({ desktop: fake.ui, DisplayError: Error }));
vi.mock("../../scripts/native/files.ts", async (load) => ({
  ...(await load<typeof Files>()),
  requireCurrent: vi.fn()
}));
vi.mock("../../scripts/native/wizard.ts", () => ({ verifyConnection: fake.verify }));
vi.mock("../../scripts/native/shared-device.ts", () => ({ sharedDevice: () => true }));
vi.mock("node:child_process", async (load) => ({
  ...(await load<typeof Child>()),
  spawn: fake.launch
}));

it("普通开页复用来源，托盘重开等待旧网关退出并重新核验设备", async () => {
  const events: string[] = [];
  let generation = 0;
  fake.launch.mockImplementation(() => {
    const n = ++generation;
    events.push("open" + String(n));
    const cb = Object.assign(new EventEmitter(), { stdout: new PassThrough(), stdin: new PassThrough() });
    cb.stdin.once("finish", () => {
      setImmediate(() => {
        events.push("close" + String(n));
        cb.stdout.end();
        cb.emit("close");
      });
    });
    cb.stdout.write("http://nm-" + String(n).repeat(32) + ".localhost:43561\n");
    return cb;
  });
  fake.verify.mockImplementation(() => {
    events.push("verify");
    return Promise.resolve();
  });
  fake.ui.mockImplementationOnce(async (_mode, action) => {
    const call = (name: string) => action([name], new AbortController().signal);
    const first = await call("open");
    expect(first[0]).toBe("opened");
    expect(await call("open")).toEqual(first);
    const next = await call("reopen");
    expect(next[0]).toBe("opened");
    expect(new URL(next[1] ?? "").origin).not.toBe(new URL(first[1] ?? "").origin);
    expect(events).toEqual(["verify", "open1", "verify", "close1", "verify", "open2"]);
    fake.verify.mockRejectedValueOnce(new Error("offline"));
    await expect(call("reopen")).rejects.toThrow("连接未核实");
    expect(events.at(-1)).toBe("close2");
    expect(fake.launch).toHaveBeenCalledTimes(2);
    expect((await call("open"))[1]).not.toBe(first[1]);
    return 0;
  });
  const row = { path: "maestro-test", entry: { target: { kind: "ssh" } } } as Registration;
  expect(await manageDesktop(row)).toBe(0);
  expect(events.at(-1)).toBe("close3");
});
