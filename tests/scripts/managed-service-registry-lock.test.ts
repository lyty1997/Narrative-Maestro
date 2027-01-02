/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：在普通用户临时目录核对两次真实登记的锁内复算、待核对和原件回退。
 */
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import type * as Fs from "node:fs";
import { tmpdir } from "node:os";
import type * as Os from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { CLI_CONFIG } from "@narrative-maestro/shared";
import type * as Shared from "@narrative-maestro/shared";
import { deviceRegistry } from "../../packages/core/src/services/cli-device.ts";
import { digest } from "../../scripts/native/package.ts";
import type * as Files from "../../scripts/native/files.ts";
import type * as Registration from "../../scripts/remote/installation.ts";
import type * as System from "../../scripts/remote/system.ts";
import type * as Restrictions from "../../scripts/remote/restrictions.ts";
import { keysMatch, missingKeys } from "../../scripts/remote/installation.ts";
import { keysFile } from "../../scripts/remote/restrictions.ts";
import { setupLock } from "../../scripts/remote/system.ts";
import { writerAddress } from "../../scripts/cross-machine/dedicated.ts";
import { identityInstallation } from "../../scripts/cross-machine/managed-site-linux.ts";
import { verifiedRegistry } from "../../scripts/cross-machine/managed-service-registry.ts";
import { writerVolume } from "../../scripts/cross-machine/managed-writer-volume.ts";
import { checkWriterSpace } from "../../scripts/cross-machine/managed-writer-space.ts";

// 不执行系统命令、联网、读取主机配置或改变属主。锁、待写原件、改名和失败回退使用实际文件。
const fixture = vi.hoisted(() => ({
  root: "uninitialized-test-directory",
  path(name: string) {
    if (!fixture.root) throw Error("missing fixture");
    return fixture.root + "/" + name;
  },
  read: vi.fn(),
  pending: vi.fn<typeof Registration.pendingDevices>(),
  renamed: vi.fn<(target: string) => void>(),
  sync: vi.fn<() => void>(),
  ip: vi.fn()
}));
vi.mock("@narrative-maestro/shared", async (load) => ({
  ...(await load<typeof Shared>()),
  get CLI_CONFIG() {
    return fixture.path("transport.json");
  }
}));
vi.mock("../../scripts/remote/restrictions.ts", async (load) => ({
  ...(await load<typeof Restrictions>()),
  get keysFile() {
    return fixture.path("authorized_keys");
  }
}));
vi.mock("../../scripts/remote/system.ts", async (load) => ({
  ...(await load<typeof System>()),
  get setupLock() {
    return fixture.path("lock");
  },
  owner: () => undefined,
  rootText: (p: string) => {
    expect(p.startsWith(fixture.root + "/")).toBe(true);
    return readFileSync(p, "utf8");
  }
}));
vi.mock("node:fs", async (load) => {
  const fs = await load<typeof Fs>();
  return {
    ...fs,
    fchownSync: vi.fn(),
    renameSync: (from: string, to: string) => {
      fs.renameSync(from, to);
      fixture.renamed(to);
    },
    fsyncSync: (fd: number) => {
      fs.fsyncSync(fd);
      fixture.sync();
    }
  };
});
vi.mock("node:os", async (load) => ({
  ...(await load<typeof Os>()),
  hostname: () => "lab",
  networkInterfaces: fixture.ip
}));
vi.mock("../../scripts/native/files.ts", async (load) => ({
  ...(await load<typeof Files>()),
  inspect: () => undefined
}));
vi.mock("../../scripts/remote/installation.ts", async (load) => ({
  ...(await load<typeof Registration>()),
  installation: fixture.read,
  deviceStatus: () => Promise.resolve({ pending: [], disabled: [] }),
  pendingDevices: fixture.pending
}));
vi.mock("../../scripts/cross-machine/managed-writer-volume.ts", { spy: true });
vi.mock("../../scripts/cross-machine/managed-writer-space.ts", { spy: true });

function request(n: number) {
  const uuid = (x: number) => "0195aaf0-0192-7000-8000-" + String(x).padStart(12, "0");
  return {
    host: writerAddress,
    request:
      JSON.stringify(
        {
          v: 2,
          request_id: uuid(n),
          ssh_public_key: "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIA" + (n === 1 ? "A" : "B").repeat(41) + "A",
          device_name: "合成测试" + String(n),
          entries: ["codex", "antigravity", "claude_code", "external_agent"].map((assistant, i) => ({
            assistant,
            entry_id: uuid(100 * n + i)
          }))
        },
        null,
        2
      ) + "\r\n"
  };
}

async function sandbox() {
  const root = mkdtempSync(join(tmpdir(), "nm-write-order-"));
  fixture.root = root;
  onTestFinished(() => {
    fixture.root = "";
    rmSync(root, { recursive: true, force: true });
  });
  expect([CLI_CONFIG, keysFile, setupLock]).toEqual(
    ["transport.json", "authorized_keys", "lock"].map((n) => join(root, n))
  );
  writeFileSync(CLI_CONFIG, JSON.stringify({ transportUid: 910, devices: [] }, null, 2) + "\r\n", {
    flag: "wx"
  });
  writeFileSync(keysFile, "", { flag: "wx" });
  function read() {
    return { data: readFileSync(CLI_CONFIG, "utf8"), keys: readFileSync(keysFile, "utf8") };
  }
  const hostKey = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIA" + "C".repeat(41) + "A";
  fixture.read.mockImplementation((_: string, allowMissing = false) => {
    const { data, keys } = read();
    const registry = deviceRegistry(data);
    const missing = missingKeys(registry, keys);
    if (!missing || (missing.length && !allowMissing)) throw Error("安装未完成");
    return {
      ...(missing.length && { missing }),
      service: { uid: 1001, gid: 1001, name: "nm-lab-writer" },
      login: { gid: 910 },
      registry,
      listener: { port: 22, hostKey, control: "fixed" }
    };
  });
  fixture.ip.mockReturnValue({ nic: [{ family: "IPv4", address: writerAddress, internal: false }] });
  const volume = { dev: 1n, bsize: 4096n, available: 1024n, freeNodes: 20n };
  vi.mocked(writerVolume).mockImplementation(() => ({ ...volume }));
  const signal = new AbortController().signal;
  const permission = { live: true, valid: true };
  fixture.renamed.mockReset();
  fixture.sync.mockReset();
  const check = () => {
    const { data, keys } = read();
    if (!keysMatch(deviceRegistry(data), keys)) throw new Error("核验时尚未安装完整");
    if (!permission.live || !permission.valid) throw new Error("expired");
  };
  const checkPending = () => {
    expect(existsSync(setupLock)).toBe(true);
    if (!permission.live) throw new Error("expired");
  };
  const site = await verifiedRegistry({ gate: digest("gate"), hostKey: digest(hostKey) }, "d".repeat(24), {
    signal,
    check,
    checkPending
  });
  const observations: string[] = [];
  const archive = { ...volume, dev: 2n };
  const projected = vi.mocked(checkWriterSpace);
  projected.mockClear();
  vi.mocked(writerVolume).mockImplementation((dir) => {
    expect(existsSync(setupLock)).toBe(true);
    if (dir === root) observations.push("check:" + String(deviceRegistry(read().data).devices.length));
    return dir === root ? { ...volume } : { ...archive };
  });
  fixture.pending.mockReset().mockImplementation((current) => {
    expect(existsSync(setupLock)).toBe(true);
    const { data, keys } = read();
    expect(data).toBe(JSON.stringify(current.registry) + "\n");
    expect(keysMatch(current.registry, keys)).toBe(false);
    observations.push("pending:" + String(current.registry.devices.length));
    return Promise.resolve(current.registry.devices.map((d) => d.deviceId));
  });
  const accept = (n: number) => site.accept(request(n), signal);
  return { root, observations, read, projected, archive, accept, permission, signal, volume, site };
}

it.runIf(process.platform === "linux")("初检后原件扩到一兆，锁内仍按真实回退空间拒绝首台落盘", async () => {
  const f = await sandbox();
  writeFileSync(CLI_CONFIG, f.read().data.padEnd(1048576));
  const before = f.read();
  f.volume.available = 100n;
  f.volume.freeNodes = 4n;
  await expect(f.accept(1)).rejects.toThrow();
  expect(f.projected.mock.calls[0]?.[0].previous.registry).toBe(1048576);
  expect(f.projected.mock.calls[0]?.[0].report.warnings).toContain("registry");
  expect(fixture.pending).not.toHaveBeenCalled();
  expect(fixture.renamed).not.toHaveBeenCalled();
  expect(f.read()).toEqual(before);
  expect(readdirSync(f.root).sort()).toEqual(["authorized_keys", "transport.json"]);
});

it.runIf(process.platform === "linux")(
  "第二台登记前按含中文的首台原件字节数复核，空间不足时保留原件",
  async () => {
    const f = await sandbox();
    await f.accept(1);
    fixture.renamed.mockClear();
    f.projected.mockClear();
    const first = f.read().data;
    const padded = first + " ".repeat(1048576 - Buffer.byteLength(first));
    expect(padded.length).toBeLessThan(1048576);
    writeFileSync(CLI_CONFIG, padded);
    const before = f.read();
    f.volume.available = 100n;
    f.volume.freeNodes = 4n;
    await expect(f.accept(2)).rejects.toThrow();
    expect(f.projected.mock.calls[0]?.[1]).toEqual({ admission: 1, part: "registry", previous: 1048576 });
    expect(fixture.pending).toHaveBeenCalledTimes(1);
    expect(fixture.renamed).not.toHaveBeenCalled();
    expect(f.read()).toEqual(before);
    expect(readdirSync(f.root).sort()).toEqual(["authorized_keys", "transport.json"]);
  }
);

async function waitingForDevice(f: Awaited<ReturnType<typeof sandbox>>, n: number) {
  const reached = new Promise<() => void>((ready) => {
    fixture.pending.mockImplementationOnce(
      (current) =>
        new Promise<string[]>((resolve) => {
          ready(() => {
            resolve(current.registry.devices.map((d) => d.deviceId));
          });
        })
    );
  });
  const response = f.accept(n);
  const release = await Promise.race([
    reached,
    response.then(() => {
      throw Error("未等待登记确认");
    })
  ]);
  return { response, release };
}

for (const n of [1, 2]) {
  it.runIf(process.platform === "linux").each(["pending", "sync", "installed"])(
    "第 " + String(n) + " 台登记在 %s 失去许可但未收到取消，锁内回退且不遗留新公钥",
    async (phase) => {
      const f = await sandbox();
      if (n === 2) await f.accept(1);
      const before = f.read();
      fixture.renamed.mockClear();
      const { response, release } = await waitingForDevice(f, n);
      expect(existsSync(setupLock)).toBe(true);
      expect(f.read().keys).toBe(before.keys);
      expect(deviceRegistry(f.read().data).devices).toHaveLength(n);
      if (phase === "pending") f.permission.live = false;
      if (phase === "sync")
        fixture.sync.mockImplementationOnce(() => {
          f.permission.live = false;
        });
      if (phase === "installed") f.permission.valid = false;
      release();
      const failure: unknown = await response.catch((error: unknown) => error);
      expect(f.signal.aborted).toBe(false);
      const after = f.read();
      expect([
        deviceRegistry(after.data).devices.length,
        after.keys === before.keys,
        after.data === before.data
      ]).toEqual([n - 1, true, true]);
      const targets = fixture.renamed.mock.calls.map(([p]) => p);
      expect(targets).toEqual(
        phase === "installed" ? [CLI_CONFIG, keysFile, keysFile, CLI_CONFIG] : [CLI_CONFIG, CLI_CONFIG]
      );
      expect(readdirSync(f.root).sort()).toEqual(["authorized_keys", "transport.json"]);
      expect(failure).toBeInstanceOf(Error);
      expect((failure as Error).message).toContain("已回退本次预登记");
    }
  );
}

it.runIf(process.platform === "linux")("两台实际答复均在锁内写前逐字节复算，公钥发布前再次核实", async () => {
  const f = await sandbox();
  for (const n of [1, 2]) {
    const previous = Buffer.byteLength(f.read().data);
    const response = await f.accept(n);
    const { data, keys } = f.read();
    const devices = deviceRegistry(data).devices;
    expect(devices.at(-1)?.enrollment).toEqual({ request: request(n).request, answer: response.answer });
    for (const part of ["registry", "keys"]) {
      const entry = f.projected.mock.calls.shift();
      expect(entry?.[1]).toEqual({ admission: n - 1, part, previous });
      expect(entry?.[0].admissions[n - 1]).toEqual({
        registry: Buffer.byteLength(data),
        keys: Buffer.byteLength(keys)
      });
    }
    expect(readdirSync(f.root).sort()).toEqual(["authorized_keys", "transport.json"]);
  }
  expect(f.observations).toEqual(["check:0", "pending:1", "check:1", "check:1", "pending:2", "check:2"]);
});

it.runIf(process.platform === "linux").each([1, 2])(
  "第 %s 台等待确认时耗尽归档空间，锁内回退到本次写入前原件",
  async (n) => {
    const f = await sandbox();
    if (n === 2) await f.accept(1);
    const before = f.read();
    fixture.pending.mockImplementationOnce((current) => {
      expect(existsSync(setupLock)).toBe(true);
      expect(f.read().data).not.toBe(before.data);
      expect(f.read().keys).toBe(before.keys);
      f.archive.available = 0n;
      return Promise.resolve(current.registry.devices.map((d) => d.deviceId));
    });
    await expect(f.accept(n)).rejects.toThrow("已回退本次预登记");
    expect(f.read()).toEqual(before);
    expect(readdirSync(f.root).sort()).toEqual(["authorized_keys", "transport.json"]);
  }
);

it.runIf(process.platform === "linux").each([1, 2])(
  "第 %s 台待确认时仅承认锁内同一登记中间态，停机回退后不再承认",
  async (n) => {
    const f = await sandbox();
    if (n === 2) await f.accept(1);
    const before = f.read();
    const gate = digest("gate");
    const { response, release } = await waitingForDevice(f, n);
    const pending = f.site.pendingRegistration();
    try {
      expect(existsSync(setupLock)).toBe(true);
      expect(pending?.run).toBe("d".repeat(24));
      expect(() => identityInstallation(gate)).toThrow();
      const actual = identityInstallation(gate, pending);
      expect(actual.missing).toEqual([actual.registry.devices.at(-1)?.deviceId]);
      expect(() => pending?.verify({ ...actual, missing: [] })).toThrow();
      expect(() => pending?.verify({ ...actual, listener: { ...actual.listener, port: 1234 } })).toThrow();
      const current = f.read();
      writeFileSync(CLI_CONFIG, current.data + " ");
      expect(() => identityInstallation(gate, pending)).toThrow();
      writeFileSync(CLI_CONFIG, current.data);
      if (n === 2) {
        writeFileSync(keysFile, "");
        expect(() => identityInstallation(gate, pending)).toThrow();
        writeFileSync(keysFile, current.keys);
      }
    } finally {
      f.permission.live = false;
      release();
      await response.catch(() => undefined);
    }
    await expect(response).rejects.toThrow("已回退本次预登记");
    expect(f.read()).toEqual(before);
    expect(f.site.pendingRegistration()).toBeUndefined();
    expect(() => identityInstallation(gate, pending)).toThrow();
    expect(identityInstallation(gate).registry.devices).toHaveLength(n - 1);
  }
);
