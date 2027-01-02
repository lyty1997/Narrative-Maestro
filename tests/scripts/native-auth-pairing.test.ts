/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：以临时回环连接验证设备配对、错码与中断的可见结果。
 */

import { activateRegistered, permitActivation, inFlight } from "../../apps/api/src/cli/activation.ts";
import { once } from "node:events";
import { createServer } from "node:net";
import { it, expect, vi } from "vitest";
import { Channel, dial } from "../../packages/core/src/pairing/channel.ts";
import { issueCode, requestDevice, acceptDevice } from "../../packages/core/src/pairing/protocol.ts";
import { endpoint } from "../../packages/core/src/pairing/endpoint.ts";
import { sampleDevice } from "./device-sample.ts";

it.each(["成功", "错码", "中断"])(
  "本机真实配对连接 · %s",
  async (mode) => {
    const { request, answer } = sampleDevice();
    const { code, record } = await issueCode();
    const create = vi.fn(() => request);
    const register = vi.fn((received) => {
      expect(received).toEqual(request);
      return Promise.resolve(answer);
    });
    const signal = AbortSignal.timeout(8000);
    let done: Promise<boolean> | undefined;
    const server = createServer((socket) => {
      const channel = new Channel(socket, signal);
      done = acceptDevice(channel, record, register)
        .then(
          () => true,
          () => false
        )
        .finally(() => channel.close());
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    try {
      const address = server.address();
      if (!address || typeof address === "string") throw new Error();
      const result = dial({ host: "127.0.0.1", port: address.port }, signal, async (channel) => {
        if (mode === "中断") return;
        return requestDevice(
          channel,
          mode === "错码" ? (code.startsWith("X") ? "A" : "X") + code.slice(1) : code,
          create
        );
      });
      if (mode === "成功") await expect(result).resolves.toEqual(answer);
      else if (mode === "错码") await expect(result).rejects.toThrow();
      else await result;
      expect(await done).toBe(mode === "成功");
      expect(create).toHaveBeenCalledTimes(mode === "成功" ? 1 : 0);
      expect(register).toHaveBeenCalledTimes(mode === "成功" ? 1 : 0);
    } finally {
      await new Promise<void>((resolve) =>
        server.close(() => {
          resolve();
        })
      );
    }
  },
  15000
);
it("发现和手填均只接受私网临时端口", () => {
  for (const host of [
    "localhost",
    "127.0.0.1",
    "172.32.0.1",
    "169.254.0.1",
    "192.168.0.288",
    "::1",
    "0.0.0.0"
  ])
    expect(endpoint.safeParse({ host, port: 2345 }).success).toBe(false);
  expect(endpoint.safeParse({ host: "192.168.0.2", port: 2345 }).success).toBe(true);
});
it("共享设备必须在原登录有效时激活，原回执丢失只读核对，失效后不能复用", async () => {
  const { device } = sampleDevice(undefined, true);
  const id = device.deviceId;
  const pendingDevices = vi.fn<() => Promise<string[] | null>>(() => Promise.resolve([id]));
  const activateDevice = vi.fn(() => Promise.resolve(true));
  const service = { pairing: { pendingDevices, activateDevice } };
  expect(await activateRegistered(service, device)).toBe(false);
  const invalid = permitActivation(id, () => Promise.resolve(false));
  expect(await activateRegistered(service, device)).toBe(false);
  invalid();
  const valid = permitActivation(id, () => Promise.resolve(true));
  try {
    expect(await activateRegistered(service, device)).toBe(true);
    expect(inFlight(id)).toBe(false);
  } finally {
    valid();
  }
  expect(await activateRegistered(service, device)).toBe(false);
  pendingDevices.mockResolvedValueOnce([]);
  expect(await activateRegistered(service, device)).toBe(true);
  pendingDevices.mockResolvedValueOnce(null);
  expect(await activateRegistered(service, device)).toBe(false);
  expect(activateDevice).toHaveBeenCalledTimes(1);
});
it("登录失效与激活同时发生，写入前必须重新检查原窗口", async () => {
  const { device } = sampleDevice(undefined, true);
  const id = device.deviceId;
  const activateDevice = vi.fn(() => Promise.resolve(true));
  const revoke = permitActivation(id, () => {
    expect(inFlight(id)).toBe(true);
    revoke();
    return Promise.resolve(true);
  });
  const result = await activateRegistered(
    { pairing: { pendingDevices: () => Promise.resolve([id]), activateDevice } },
    device
  );
  expect(result).toBe(false);
  expect(activateDevice).not.toHaveBeenCalled();
});
