/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：以真实登记请求、容量预演及移除计划，验证专机登记与退役的交接。
 */
import type * as Os from "node:os";
import { beforeEach, expect, it, vi } from "vitest";
import { CLI_CONFIG } from "@narrative-maestro/shared";
import type * as Registry from "../../scripts/remote/registry.ts";
import { deviceRegistry } from "../../packages/core/src/services/cli-device.ts";
import { digest } from "../../scripts/native/package.ts";
import type * as Files from "../../scripts/native/files.ts";
import type * as Registration from "../../scripts/remote/installation.ts";
import type * as Remove from "../../scripts/remote/remove.ts";
import type * as System from "../../scripts/remote/system.ts";
import { removalPlan } from "../../scripts/remote/remove.ts";
import { writerAddress } from "../../scripts/cross-machine/dedicated.ts";
import { idleActivity, verifiedRegistry } from "../../scripts/cross-machine/managed-service-registry.ts";
import { historyRoot, writerVolume } from "../../scripts/cross-machine/managed-writer-volume.ts";
vi.mock("../../scripts/cross-machine/managed-writer-volume.ts", { spy: true });

const product = vi.hoisted(() => ({
  status: vi.fn<typeof Registration.deviceStatus>(),
  installation: vi.fn(),
  register: vi.fn<typeof Registry.register>(),
  remove: vi.fn<typeof Remove.clear>(),
  text: vi.fn(),
  ip: vi.fn(),
  inspect: vi.fn()
}));
vi.mock("node:os", async (load) => ({
  ...(await load<typeof Os>()),
  hostname: () => "lab",
  networkInterfaces: product.ip
}));
vi.mock("../../scripts/native/files.ts", async (load) => ({
  ...(await load<typeof Files>()),
  inspect: product.inspect
}));
vi.mock("../../scripts/remote/system.ts", async (load) => ({
  ...(await load<typeof System>()),
  owner: () => undefined,
  rootText: product.text
}));
vi.mock("../../scripts/remote/registry.ts", () => ({ register: product.register }));
vi.mock("../../scripts/remote/installation.ts", async (load) => ({
  ...(await load<typeof Registration>()),
  deviceStatus: product.status,
  installation: product.installation
}));
vi.mock("../../scripts/remote/remove.ts", async (load) => ({
  ...(await load<typeof Remove>()),
  clear: product.remove
}));

const uuid = (n: number) => "0195aaf0-0192-7000-8000-" + String(n).padStart(12, "0");
const key = (n: string) => "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIA" + n.repeat(41) + "A";
const hostKey = key("C");
const pins = { gate: digest("gate"), hostKey: digest(hostKey) };
const run = "d".repeat(24);
const empty = { pending: [], disabled: [] };
function frame(n: number) {
  return {
    host: writerAddress,
    request:
      JSON.stringify({
        v: 2,
        request_id: uuid(n),
        ssh_public_key: key(n === 1 ? "A" : "B"),
        device_name: "fiction",
        entries: ["codex", "antigravity", "claude_code", "external_agent"].map((assistant, i) => ({
          assistant,
          entry_id: uuid(100 * n + i)
        }))
      }) + "\r\n"
  };
}
beforeEach(() => {
  vi.resetAllMocks();
});
function sample() {
  const volume = { dev: 1n, bsize: 4096n, available: 1024n, freeNodes: 20n };
  vi.mocked(writerVolume).mockImplementation(() => ({ ...volume }));
  let keys = "";
  let registry = deviceRegistry(JSON.stringify({ transportUid: 910, devices: [] }));
  const read = () => ({
    service: { uid: 1001, gid: 1001, name: "nm-lab-writer" },
    login: { gid: 910 },
    registry: structuredClone(registry),
    listener: { port: 22, hostKey, control: "fixed" }
  });
  product.ip.mockReturnValue({ n: [{ family: "IPv4", address: writerAddress, internal: false }] });
  product.installation.mockImplementation(read);
  product.text.mockImplementation((file: string) =>
    file === CLI_CONFIG ? JSON.stringify(registry) + "\n" : keys
  );
  product.status.mockResolvedValue(empty);
  product.register.mockImplementation((site, next, extra, _hash, _signal, check) => {
    expect(site).toEqual(read());
    const previous = JSON.stringify(site.registry) + "\n";
    const data = JSON.stringify(next) + "\n";
    for (const part of ["registry", "keys", "publish"] as const)
      check?.({ part, previous, data, keys: keys + extra });
    keys += extra;
    registry = deviceRegistry(JSON.stringify(next));
    check?.({ part: "installed", previous, data, keys });
    return Promise.resolve();
  });
  product.remove.mockImplementation((site, id, gate) => {
    expect(gate).toBe(pins.gate);
    expect(site).toEqual(read());
    const plan = removalPlan(registry, id, keys);
    keys = plan.remaining;
    registry = plan.after;
    return Promise.resolve();
  });
  const shutdown = new AbortController();
  const window = new AbortController();
  const permitted = { signal: shutdown.signal, check: vi.fn(), checkPending: vi.fn() };
  const begin = () => verifiedRegistry(pins, run, permitted);
  return { read, window, begin, permitted, shutdown, volume };
}

it.each([1, 2])("第 %s 台写入前复查归档卷，禁止先登记再补查", async (position) => {
  const f = sample();
  const registry = await f.begin();
  if (position === 2) await registry.accept(frame(1), f.window.signal);
  const before = f.read();
  vi.mocked(writerVolume).mockImplementation((dir) =>
    dir === historyRoot ? { ...f.volume, dev: 2n, available: 0n } : { ...f.volume }
  );
  await expect(registry.accept(frame(position), f.window.signal)).rejects.toThrow();
  expect(f.read()).toEqual(before);
  expect(product.remove).not.toHaveBeenCalled();
});

it.each([1, 2])("退役第 %s 台前重查余量，缺节点时不触发该次禁用或重复移除", async (position) => {
  const f = sample();
  const registry = await f.begin();
  for (const n of [1, 2]) await registry.accept(frame(n), f.window.signal);
  await registry.freeze(f.permitted);
  const [first, second] = f.read().registry.devices.map((d) => d.deviceId);
  if (!first || !second) throw new Error("missing devices");
  if (position === 2) await registry.remove(first, f.permitted);
  const before = f.read();
  f.volume.freeNodes = 2n;
  for (let attempt = 0; attempt < 2; attempt++) {
    await expect(registry.remove(position === 1 ? first : second, f.permitted)).rejects.toThrow();
    expect(f.read()).toEqual(before);
    expect(product.remove).toHaveBeenCalledTimes(position - 1);
  }
});

it("无活动 API 才认空登记，归档和登记同时还原不能绕过本机首次核准", async () => {
  const f = sample();
  const first = digest(JSON.stringify([f.read().registry, null]));
  expect(idleActivity(pins.gate, first)).toEqual({ ...empty, expired: 0, history: undefined });
  expect(() => idleActivity(pins.gate, digest("old"))).toThrow();
  product.inspect.mockReturnValueOnce({});
  expect(() => idleActivity(pins.gate, first)).toThrow();
  product.text.mockReturnValueOnce("unexpected");
  expect(() => idleActivity(pins.gate, first)).toThrow();
  const active = await f.begin();
  await active.accept(frame(1), f.window.signal);
  expect(() => idleActivity(pins.gate)).toThrow();
});

it.each([1, 2])("第 %s 台先登记，冻结后仅可按本地顺序退役，每步复核实际状态", async (first) => {
  const f = sample();
  const registry = await f.begin();
  for (const item of [first, 3 - first]) await registry.accept(frame(item), f.window.signal);
  expect(product.register).toHaveBeenCalledTimes(2);
  expect(registry.activity).toThrow();
  await registry.freeze(f.permitted);
  const ids = f.read().registry.devices.map((d) => d.deviceId);
  expect(ids).toHaveLength(2);
  for (const id of ids) {
    await registry.remove(id, f.permitted);
    expect(registry.activity()).toMatchObject({ ...empty, expired: 0 });
  }
  expect(f.read().registry.devices).toHaveLength(0);
  expect(f.read().registry.removed?.map((d) => d.deviceId)).toEqual(ids);
  expect(product.remove).toHaveBeenCalledTimes(2);
  expect(product.status).toHaveBeenCalledTimes(8);
});

it.each(["offline", "pending", "disabled", "stop", "wrong-host", "moved", "missing"])(
  "登记前遇到 %s，不代替本次授权或创建登记",
  async (mode) => {
    const f = sample();
    const registry = await f.begin();
    const data = frame(1);
    if (mode === "offline") product.status.mockResolvedValueOnce(undefined);
    if (mode === "pending") product.status.mockResolvedValueOnce({ ...empty, pending: [uuid(100)] });
    if (mode === "disabled") product.status.mockResolvedValueOnce({ ...empty, disabled: [uuid(200)] });
    if (mode === "wrong-host") data.host = "127.0.0.1";
    if (mode === "missing") data.request = data.request.replace("external_agent", "missing");
    if (mode === "stop" || mode === "moved")
      product.status.mockImplementationOnce(() => {
        if (mode === "stop") f.shutdown.abort();
        else product.installation.mockReturnValue({ ...f.read(), listener: { control: "changed" } });
        return Promise.resolve(empty);
      });
    await expect(registry.accept(data, f.window.signal)).rejects.toThrow();
    expect(product.register).not.toHaveBeenCalled();
    expect(product.remove).not.toHaveBeenCalled();
  }
);
it("API 无法证明就绪，绝不开启登记", async () => {
  const f = sample();
  product.status.mockResolvedValue(undefined);
  await expect(f.begin()).rejects.toThrow();
  expect(product.register).not.toHaveBeenCalled();
});
it("同一请求不签发第二次，登记后掉线或应答丢失保留原件", async () => {
  const f = sample();
  const registry = await f.begin();
  await registry.accept(frame(1), f.window.signal);
  await expect(registry.accept(frame(1), f.window.signal)).rejects.toThrow();
  expect(product.register).toHaveBeenCalledTimes(1);
  await expect(registry.accept(frame(2), f.window.signal)).rejects.toThrow();
  expect(f.read().registry.devices).toHaveLength(1);
});

it.each(["third", "partial", "reorder", "pending", "stopped", "stale"])(
  "退役边界 %s 失败不得启动新的清理",
  async (mode) => {
    const f = sample();
    const registry = await f.begin();
    await registry.accept(frame(1), f.window.signal);
    if (mode === "partial") {
      await expect(registry.freeze(f.permitted)).rejects.toThrow();
    } else {
      await registry.accept(frame(2), f.window.signal);
      const [a, b] = f.read().registry.devices;
      if (!a || !b) throw Error("fixture");
      if (mode === "third") await expect(registry.accept(frame(2), f.window.signal)).rejects.toThrow();
      else {
        await registry.freeze(f.permitted);
        if (mode === "pending") product.status.mockResolvedValueOnce({ ...empty, pending: [a.deviceId] });
        if (mode === "stopped")
          product.status.mockImplementationOnce(() => {
            f.shutdown.abort();
            return Promise.resolve(empty);
          });
        if (mode === "stale") product.remove.mockResolvedValueOnce(undefined);
        await expect(
          registry.remove(mode === "reorder" ? b.deviceId : a.deviceId, f.permitted)
        ).rejects.toThrow();
        await expect(registry.remove(a.deviceId, f.permitted)).rejects.toThrow();
      }
      expect(product.register).toHaveBeenCalledTimes(2);
    }
    expect(product.remove).toHaveBeenCalledTimes(mode === "stale" ? 1 : 0);
  }
);
