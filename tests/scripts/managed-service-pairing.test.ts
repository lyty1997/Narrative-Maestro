/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：临时 Unix 套接字实测本机对端和双设备窗口，系统所有权与登记写入仅用夹具。
 */
import type * as Fs from "node:fs";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { connect } from "node:net";
import { once } from "node:events";
import { describe, expect, test, vi } from "vitest";
import { dial } from "../../packages/core/src/pairing/channel.ts";
import type * as Channels from "../../packages/core/src/pairing/channel.ts";
import { enrollmentReply } from "../../packages/core/src/pairing/endpoint.ts";
import { openWriterRegistrar } from "../../scripts/cross-machine/managed-service-pairing.ts";

const ctl = vi.hoisted(() => ({ path: "", group: 0, start: vi.fn() }));
vi.mock("../../scripts/cross-machine/managed-service-registry.ts", () => ({ verifiedRegistry: ctl.start }));
vi.mock("../../scripts/remote/system.ts", () => ({ owner: () => undefined }));
vi.mock("../../packages/core/src/pairing/channel.ts", async (load) => ({
  ...(await load<typeof Channels>()),
  get pairingSocket() {
    return ctl.path;
  }
}));
vi.mock("node:fs", async (load) => {
  const fs = await load<typeof Fs>();
  return {
    ...fs,
    chownSync(file: string, uid: number, gid: number) {
      expect([file, uid, gid]).toEqual([ctl.path, 0, ctl.group]);
    },
    lstatSync(file: string, options?: Fs.StatOptions) {
      const stat = fs.lstatSync(file, options);
      if (!stat || file !== ctl.path || !stat.isSocket()) return stat;
      return Object.assign(stat, { uid: 0, gid: ctl.group });
    }
  };
});
async function lab(run: (f: ReturnType<typeof fixture>) => Promise<void>, expectStopFailure = false) {
  const root = mkdtempSync(join(tmpdir(), "reg-"));
  ctl.path = join(root, "test.sock");
  const f = fixture();
  try {
    await run(f);
  } finally {
    f.cancel.abort();
    if (expectStopFailure) await expect(f.held()?.drain()).rejects.toThrow();
    else await f.held()?.drain();
    rmSync(root, { recursive: true, force: true });
  }
}
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}
function fixture() {
  const cancel = new AbortController();
  const hold = vi.fn();
  const accept = vi
    .fn<(data: unknown, signal: AbortSignal) => Promise<{ answer: string }>>()
    .mockResolvedValue({ answer: "ok" });
  const freeze = vi.fn().mockResolvedValue(undefined);
  const registry = { uid: process.getuid?.(), accept, freeze, pendingRegistration: vi.fn() };
  ctl.start.mockResolvedValue(registry);
  const gate = {
    signal: cancel.signal,
    check: vi.fn(),
    checkPending: vi.fn(),
    confirmRegistration: vi.fn<() => Promise<void>>().mockResolvedValue(undefined)
  };
  let ref: Awaited<ReturnType<typeof openWriterRegistrar>> | undefined;
  async function start() {
    ctl.group = Number(registry.uid);
    ref = await openWriterRegistrar({ gate: "g", hostKey: "h" }, "a".repeat(24), gate, hold);
    return ref;
  }
  const send = () =>
    dial({ path: ctl.path }, AbortSignal.timeout(4000), async (channel) => {
      await channel.send({ host: "192.168.0.164", request: "example" });
      return await channel.read(enrollmentReply);
    });
  return { cancel, hold, accept, registry, freeze, gate, start, send, held: () => ref };
}
describe.runIf(process.platform === "linux")("仅开放本轮的本机登记入口", () => {
  test.each(["允许", "拒绝", "停用"] as const)("受管启动时限，监听后核验%s才决定登记可用性", async (mode) => {
    await lab(async (f) => {
      const blocked = deferred<undefined>();
      const waiting = deferred<undefined>();
      f.gate.confirmRegistration.mockImplementationOnce(async () => {
        waiting.resolve(undefined);
        await blocked.promise;
        if (mode === "拒绝") throw Error("失效");
      });
      const task = f.start();
      const outcome = task.then(
        () => true,
        () => false
      );
      try {
        expect(await Promise.race([waiting.promise, outcome])).toBeUndefined();
        expect(existsSync(ctl.path)).toBe(true);
        await expect(f.send()).rejects.toThrow();
        expect(f.accept).not.toHaveBeenCalled();
        if (mode === "停用") f.cancel.abort();
        blocked.resolve(undefined);
        expect(await outcome).toBe(mode === "允许");
        expect(f.gate.confirmRegistration).toHaveBeenCalledOnce();
        if (mode === "允许") {
          await expect(f.send()).resolves.toEqual({ answer: "ok" });
          expect(f.accept).toHaveBeenCalledOnce();
        } else {
          expect(f.accept).not.toHaveBeenCalled();
          expect(existsSync(ctl.path)).toBe(false);
        }
      } finally {
        blocked.resolve(undefined);
        await outcome;
      }
    });
  });
  test("真实内核 UID 与受许可写作服务一致才交付，两次后关闭，退役独立核验", async () => {
    await lab(async (f) => {
      const port = await f.start();
      expect(port.pendingRegistration).toBe(f.registry.pendingRegistration);
      await expect(f.send()).resolves.toEqual({ answer: "ok" });
      await expect(f.send()).resolves.toEqual({ answer: "ok" });
      await port.freeze(f.gate);
      expect(existsSync(ctl.path)).toBe(false);
      await expect(f.send()).rejects.toThrow();
      expect(f.accept).toHaveBeenCalledTimes(2);
      expect(f.freeze).toHaveBeenCalledTimes(1);
      expect(f.hold).not.toHaveBeenCalled();
    });
  });
  test("实际对端不属于所选用户，拒绝登记并回收入口", async () => {
    await lab(async (f) => {
      f.registry.uid = Number(process.getuid?.()) + 1;
      const port = await f.start();
      await expect(f.send()).rejects.toThrow();
      await expect(port.freeze(f.gate)).rejects.toThrow();
      expect(f.accept).not.toHaveBeenCalled();
      expect(f.hold).toHaveBeenCalledTimes(1);
      expect(existsSync(ctl.path)).toBe(false);
    });
  });
  test("停止落盘失败也必须关窗，并向持锁者报告收尾失败", async () => {
    await lab(async (f) => {
      f.hold.mockImplementationOnce(() => {
        throw Error("stop failed");
      });
      f.accept.mockRejectedValueOnce(Error("cancelled"));
      const port = await f.start();
      await expect(f.send()).rejects.toThrow();
      await expect(port.drain()).rejects.toThrow();
      expect(f.hold).toHaveBeenCalledTimes(1);
      expect(existsSync(ctl.path)).toBe(false);
    }, true);
  });
  test("旧登记仍在，本轮不得替换或删除文件", async () => {
    await lab(async (f) => {
      writeFileSync(ctl.path, "held");
      await expect(f.start()).rejects.toThrow();
      expect(existsSync(ctl.path)).toBe(true);
    });
  });
  test("取消时即刻关窗并等待已开始的登记退出，不把迟到成功交给对端", async () => {
    await lab(async (f) => {
      const waiting = deferred<undefined>();
      const started = deferred<AbortSignal>();
      f.accept.mockImplementation(async (_, signal) => {
        started.resolve(signal);
        await waiting.promise;
        return { answer: "late" };
      });
      const port = await f.start();
      const result = expect(f.send()).rejects.toThrow();
      const signal = await started.promise;
      let drained = false;
      const done = port.drain().then(() => {
        drained = true;
      });
      try {
        expect(signal.aborted).toBe(true);
        await result;
        expect(drained).toBe(false);
      } finally {
        waiting.resolve(undefined);
        await done;
      }
      expect(existsSync(ctl.path)).toBe(false);
      expect(f.freeze).not.toHaveBeenCalled();
    });
  });
  test("无帧的已连接对端不能阻塞停止", async () => {
    await lab(async (f) => {
      const port = await f.start();
      const socket = connect(ctl.path);
      socket.on("error", () => {
        socket.destroy();
      });
      try {
        await once(socket, "connect");
        f.cancel.abort();
        await port.drain();
        expect(f.accept).not.toHaveBeenCalled();
        expect(existsSync(ctl.path)).toBe(false);
      } finally {
        socket.destroy();
      }
    });
  });
});
