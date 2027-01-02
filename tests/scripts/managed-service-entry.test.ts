/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：真实临时 Unix 流、SO_PEERCRED、独立签名和 SQLite。仅把本机 UID 映射为夹具两端，禁止触碰系统目录。
 */

import { generateKeyPairSync } from "node:crypto";
import { once } from "node:events";
import type * as Fs from "node:fs";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test, vi } from "vitest";
import type * as Kernel from "../../apps/api/src/cli/peer.ts";
import type * as Platform from "../../scripts/remote/system.ts";
import { writerInstance } from "../../scripts/cross-machine/dedicated.ts";
import {
  labPolicy,
  proofHash,
  signLabRecord,
  verifyLabOperation,
  verifyLabReceipt,
  type LabAction
} from "../../scripts/cross-machine/lab-admission.ts";
import { initializeLabLedger, LabLedger } from "../../scripts/cross-machine/lab-ledger.ts";
import { reserveSignedRun } from "../../scripts/cross-machine/lab-reservation.ts";
import { cleanupHash } from "../../scripts/cross-machine/lab-soak.ts";
import { exchangeWriterBytes } from "../../scripts/cross-machine/controller-channel.ts";
import { controllerWriter } from "../../scripts/cross-machine/controller-writer.ts";
import {
  connectEntry,
  readEntry,
  submitEntry
} from "../../scripts/cross-machine/managed-service-entry-channel.ts";
import { writerPrecommit, writeWindow } from "../../scripts/cross-machine/managed-service-wire-precommit.ts";
import type { ManagedWriter } from "../../scripts/cross-machine/managed-writer.ts";
import {
  dispatchEntry,
  entryOutput,
  type EntryRoutes
} from "../../scripts/cross-machine/managed-service-entry-envelope.ts";
import { serveEntry } from "../../scripts/cross-machine/managed-service-entry-listener.ts";
import { whileActive } from "../../scripts/cross-machine/managed-service-pipe-io.ts";
import type * as Pins from "../../scripts/cross-machine/managed-service-entry-policy.ts";
import { checkWriterLimits } from "../../scripts/cross-machine/managed-writer-capacity.ts";

const ctl = vi.hoisted(() => ({ path: "", base: "", caller: 911, peer: 0, kernel: [] as number[] }));
vi.mock("../../scripts/remote/system.ts", async (load) => ({
  ...(await load<typeof Platform>()),
  owner: (path: string) => {
    expect(path).toBe("/run");
  }
}));
vi.mock("../../scripts/cross-machine/managed-service-unit.ts", () => ({
  servicePaths: {
    get base() {
      return ctl.base;
    }
  }
}));
vi.mock("../../scripts/cross-machine/managed-service-entry-policy.ts", async (load) => ({
  ...(await load<typeof Pins>()),
  get entrySocket() {
    return ctl.path;
  }
}));
vi.mock("../../apps/api/src/cli/peer.ts", async (load) => {
  const real = await load<typeof Kernel>();
  return {
    async peerUid(socket: Socket) {
      const uid = await real.peerUid(socket);
      if (uid === undefined || uid !== process.getuid?.()) return undefined;
      ctl.kernel.push(uid);
      return "server" in socket && socket.server ? ctl.caller : ctl.peer;
    }
  };
});
vi.mock("node:fs", async (load) => {
  const fs = await load<typeof Fs>();
  return {
    ...fs,
    chownSync(path: string, uid: number, gid: number) {
      expect([path, uid, gid]).toEqual([ctl.path, 0, 911]);
    },
    lstatSync(path: string, options?: Fs.StatOptions) {
      const stat = fs.lstatSync(path, options);
      if (!stat || path !== ctl.path || !stat.isSocket()) return stat;
      return Object.assign(stat, { uid: 0, gid: 911 });
    }
  };
});

const scope = {
  uid: 911,
  source: "192.168.0.163",
  account: "nm-lab-transfer",
  instance: writerInstance,
  port: 22,
  key: "c".repeat(64),
  fingerprint: "SHA256:" + "A".repeat(43)
} as const;
const hash = (n: number) => n.toString(16).padStart(64, "0");
const id = (n: number) => hash(n).slice(-24);
const pack = (input: unknown) => Buffer.from(JSON.stringify(input));
const users = "35d23f71-14f3-4621-a6ff-ec6451273084";
const slot = {
  slot: id(1),
  writer: "192.168.0.164",
  linux: { instance: writerInstance, user: "nm-lab-writer" },
  windows: { instance: users, user: "nm-lab-a" },
  windowsB: { instance: users, user: "nm-lab-b" },
  hostKey: "a80cd622338b5ecedf8b1a137196f5132555015cbdbec8f8a44f013286d1fe51",
  version: "1.5.15",
  packages: { windows: hash(1), linux: hash(2) }
};
const pair = () => generateKeyPairSync("ed25519");
const roles = { controller: pair(), native: pair(), cross: pair(), writer: pair(), desktop: pair() };
const keys = Object.fromEntries(
  Object.entries(roles).map(([name, k]) => [
    name,
    k.publicKey.export({ format: "der", type: "spki" }).toString("base64url")
  ])
);
const binding = { campaign: id(9), generation: 1 };
const managers = {
  writerManager: hash(3),
  desktopManager: hash(4),
  writerRunner: hash(5),
  desktopRunner: hash(6)
};
const local = labPolicy.parse({
  ...binding,
  ...managers,
  keys,
  enabled: true,
  revoked: [],
  writerUid: 1001,
  windowsA: "S-1-5-21-1-2-3-1002",
  windowsB: "S-1-5-21-1-2-3-1003"
});
const source = {
  repository: "lyty1997/Narrative-Maestro",
  version: slot.version,
  commit: "1".repeat(40),
  adapter: hash(7),
  migrations: hash(8),
  lock: hash(9)
} as const;
const native = signLabRecord(
  "native",
  { ...binding, source, tools: hash(10), package: slot.packages.windows },
  roles.native.privateKey
);
const cross = signLabRecord(
  "cross",
  { ...binding, source, tools: hash(11), package: slot.packages.linux, workbench: hash(12) },
  roles.cross.privateKey
);
const controller = signLabRecord(
  "controller",
  {
    ...binding,
    ...managers,
    slot,
    run: slot.slot,
    batch: id(2),
    nativeProof: proofHash(native),
    crossProof: proofHash(cross),
    scenario: "workbench",
    build: "windows",
    round: 1
  },
  roles.controller.privateKey
);
function command(action: LabAction) {
  return pack({
    native,
    cross,
    controller,
    command: signLabRecord(
      "command",
      {
        ...binding,
        run: slot.slot,
        request: proofHash(controller),
        action
      },
      roles.controller.privateKey
    )
  });
}
const report = {
  devices: [hash(16), hash(17)],
  stopped: true,
  remaining: 0,
  unresolved: 0,
  production: true,
  workbench: true,
  charged: 0,
  active: 0,
  archiveVerified: true
};
function proof(action: LabAction, evidence = hash(40)) {
  const op = verifyLabOperation(local, command(action));
  return signLabRecord(
    "writer",
    {
      ...binding,
      run: slot.slot,
      request: op.requestHash,
      action,
      command: op.commandHash,
      result: "done",
      evidence
    },
    roles.writer.privateKey
  );
}
const sizes = { registry: 34, keys: 0, archive: 0, rows: 0 };
function ledger() {
  return new LabLedger(ctl.base, 1, () => ({ bootId: writerInstance, uptimeMs: 100 }));
}
function handlers() {
  const preflight = vi.fn<EntryRoutes["preflight"]>(() => checkWriterLimits(sizes));
  const reserve = vi.fn<EntryRoutes["reserve"]>((raw, validate) =>
    reserveSignedRun(local, raw, ledger(), roles.writer.privateKey, validate)
  );
  const beforeWrite = vi.fn<ManagedWriter["beforeWrite"]>(async (raw, phase, confirm, signal) => {
    const op = verifyLabOperation(local, raw);
    const check = await writeWindow(
      local,
      op,
      phase,
      ledger().status(),
      roles.writer.privateKey,
      confirm,
      signal
    );
    return (current) => {
      check(current ?? ledger().status());
    };
  });
  const retire = vi.fn<EntryRoutes["retire"]>().mockResolvedValue(proof("retire"));
  const collect = vi
    .fn<EntryRoutes["collect"]>()
    .mockResolvedValue({ report, receipt: proof("collect", cleanupHash("writer", report)) });
  return { preflight, reserve, retire, collect, beforeWrite };
}
function labSignal() {
  return AbortSignal.timeout(4500);
}
async function fixture(
  testFn: (args: { routes: ReturnType<typeof handlers>; stop: AbortController }) => Promise<void>
) {
  ctl.base = mkdtempSync(join(tmpdir(), "entry-"));
  ctl.path = join(ctl.base, "control.sock");
  ctl.kernel.length = 0;
  ctl.caller = scope.uid;
  ctl.peer = 0;
  const stop = new AbortController();
  const routes = handlers();
  const ready = vi.fn(() => scope);
  let service: Promise<void> | undefined;
  try {
    initializeLabLedger(ctl.base, binding.generation);
    writeFileSync(join(ctl.base, "policy.json"), pack(local), { mode: 0o400, flag: "wx" });
    // 两种传输均经过本机监听器。只回读已收件标识，不允许由这里补发原件。
    service = serveEntry(routes, stop.signal, ready, {
      snapshot() {
        throw Error("单清单不能读取账本状态");
      },
      require(op) {
        expect(op.requestHash).toBe(verifyLabOperation(local, command("stage")).requestHash);
      },
      admit() {
        throw Error("不允许收存制品");
      },
      recover: vi.fn(),
      hold: vi.fn()
    });
    await Promise.race([
      service.then(() => {
        throw Error("early close");
      }),
      vi.waitFor(
        () => {
          expect(ready).toHaveBeenCalledTimes(2);
        },
        { interval: 10, timeout: 1500 }
      )
    ]);
    await testFn({ routes, stop });
  } finally {
    stop.abort();
    try {
      await service;
      expect(existsSync(ctl.path)).toBe(false);
    } finally {
      rmSync(ctl.base, { recursive: true, force: true });
    }
  }
}
async function send(action: LabAction) {
  return entryOutput(await submitEntry(command(action), labSignal()));
}

async function commit(action: "open" | "reserve") {
  const client = controllerWriter(
    {
      bytes: 1,
      exchange(frame, signal, answer) {
        return connectEntry(signal, (socket, active) =>
          exchangeWriterBytes(
            {
              input: socket,
              output: socket,
              payload() {
                throw Error("本次没有原件");
              }
            },
            frame,
            active,
            answer
          )
        );
      }
    },
    () => local,
    labSignal()
  );
  const raw = command(action);
  return client.reserve(raw, (phase, nonce, writer) =>
    writerPrecommit(local, raw, phase, nonce, writer, roles.controller.privateKey)
  );
}

describe.runIf(process.platform === "linux")("本机受管传送", () => {
  test("真实内核 UID 校验、半关闭、预扣和原号查回，重入不重扣", async () => {
    await fixture(async ({ routes }) => {
      expect(await send("check")).toEqual({ sizes, warnings: [] });
      await expect(send("open")).rejects.toThrow();
      expect(ledger().status()).toMatchObject({ batches: 0, rounds: 0 });
      expect((await commit("open")).proof.result).toBe("accepted");
      await expect(send("reserve")).rejects.toThrow();
      expect(ledger().status()).toMatchObject({ batches: 1, rounds: 0 });
      // 两条独立连接均取得同一检查点的许可，再同时竞争写锁。后者须在写入前读到变化。
      const original = routes.beforeWrite.getMockImplementation();
      if (!original) throw Error("缺少写入复核");
      let release!: () => void;
      const ready = new Promise<void>((resolve) => {
        release = resolve;
      });
      let authorized = 0;
      routes.beforeWrite.mockImplementation(async (...args) => {
        const check = await original(...args);
        if (++authorized === 2) release();
        await whileActive(args[3], ready);
        return check;
      });
      const samples = await Promise.allSettled([commit("reserve"), commit("reserve")]);
      expect(authorized).toBe(2);
      expect(
        samples.filter((r) => r.status === "fulfilled" && r.value.proof.result === "accepted")
      ).toHaveLength(1);
      expect(samples.filter((r) => r.status === "rejected")).toHaveLength(1);
      expect(ledger().status()).toMatchObject({ batches: 1, rounds: 1, pendingRun: slot.slot });
      const query = await send("query");
      if (!("proof" in query)) throw Error("no proof");
      expect(
        verifyLabReceipt(local, "writer", query.proof, verifyLabOperation(local, command("query"))).result
      ).toBe("hold");
      expect(await send("retire")).toEqual(proof("retire"));
      expect(routes.retire.mock.calls[0]?.[1]).toBeInstanceOf(AbortSignal);
      expect(routes.retire.mock.calls[0]?.[2]).toBeTypeOf("function");
      expect(await send("collect")).toMatchObject({ report });
      expect(await send("stop")).toMatchObject({ fresh: false });
      await expect(commit("reserve")).rejects.toThrow();
      expect(ledger().status()).toMatchObject({ batches: 1, rounds: 1, stopped: "manual" });
      expect(routes.reserve).toHaveBeenCalledTimes(4);
      expect(ctl.kernel).toHaveLength(22);
      expect(new Set(ctl.kernel)).toEqual(new Set([process.getuid?.()]));
    });
  });
  test.each(["caller", "peer"] as const)("拒绝错端 %s，动作没有进入预检", async (side) => {
    await fixture(async ({ routes }) => {
      ctl[side] = 51;
      await expect(send("check")).rejects.toThrow();
      expect(routes.preflight).not.toHaveBeenCalled();
      expect(ctl.kernel.length).toBeGreaterThan(0);
    });
  });
  test("先收到完整清单仍等 EOF，拼接或未到 EOF 停用不进入预扣", async () => {
    await fixture(async ({ routes, stop }) => {
      for (const more of [true, false]) {
        const socket = new Socket({ allowHalfOpen: true });
        try {
          socket.connect(ctl.path);
          await once(socket, "connect");
          socket.write(command("reserve"));
          await vi.waitFor(() => {
            expect(ctl.kernel.length).toBe(more ? 1 : 2);
          });
          expect(routes.reserve).not.toHaveBeenCalled();
          if (more) socket.end(command("open"));
          else stop.abort();
          await expect(readEntry(socket, labSignal())).rejects.toThrow();
        } finally {
          socket.destroy();
        }
      }
      expect(routes.reserve).not.toHaveBeenCalled();
    });
  });
  test("停止先断开回执通道，外层仍能取消未决退役，不能等待自己才能触发的收尾", async () => {
    let fail!: (reason: Error) => void;
    const deferred = new Promise<ReturnType<typeof proof>>((_, reject) => {
      fail = reject;
    });
    try {
      await fixture(async ({ routes, stop }) => {
        routes.retire.mockReturnValueOnce(deferred);
        const submitted = send("retire");
        const outcome = expect(submitted).rejects.toThrow();
        await vi.waitFor(() => {
          expect(routes.retire).toHaveBeenCalledTimes(1);
        });
        stop.abort();
        await outcome;
        expect(routes.retire).toHaveBeenCalledTimes(1);
      });
    } finally {
      fail(Error("cancelled by owner"));
    }
  });
  test("多个会话停在输入时全部中断，退出后收回本次套接字", async () => {
    await fixture(async ({ routes, stop }) => {
      const sockets = Array.from({ length: 4 }, () => new Socket({ allowHalfOpen: true }));
      try {
        for (const s of sockets) {
          s.connect(ctl.path);
          await once(s, "connect");
          s.write(command("check"));
        }
        await vi.waitFor(() => {
          expect(ctl.kernel.length).toBe(4);
        });
        await expect(send("check")).rejects.toThrow();
        stop.abort();
        await Promise.all(
          sockets.map(async (s) => {
            await expect(readEntry(s, labSignal())).rejects.toThrow();
          })
        );
        expect(routes.preflight).not.toHaveBeenCalled();
      } finally {
        for (const s of sockets) s.destroy();
      }
    });
  });
});

test("控制端原清单没附阶段确认、换签、代次变化或撤销均不能触发任务", async () => {
  const routes = handlers();
  for (const action of ["open", "reserve", "start", "stage"] as const)
    await expect(dispatchEntry(command(action), routes, () => local, labSignal())).rejects.toThrow();
  const raw = command("check");
  await expect(
    dispatchEntry(raw, routes, () => ({ ...local, generation: 2 }), labSignal())
  ).rejects.toThrow();
  await expect(
    dispatchEntry(raw, routes, () => ({ ...local, revoked: [proofHash(native)] }), labSignal())
  ).rejects.toThrow();
  await expect(
    dispatchEntry(
      Buffer.from(raw.toString().replace(native.signature, "B".repeat(86))),
      routes,
      () => local,
      labSignal()
    )
  ).rejects.toThrow();
  for (const fn of Object.values(routes)) expect(fn).not.toHaveBeenCalled();
});

test("撤销、错步骤回执、不同回收摘要或原始异常不能下发，退役只调用一次", async () => {
  const routes = handlers();
  const stop = new AbortController();
  routes.retire.mockImplementationOnce(() => {
    stop.abort();
    return Promise.resolve(proof("retire"));
  });
  await expect(dispatchEntry(command("retire"), routes, () => local, stop.signal)).rejects.toThrow();
  expect(routes.retire).toHaveBeenCalledTimes(1);
  routes.retire.mockResolvedValueOnce(proof("collect"));
  await expect(dispatchEntry(command("retire"), routes, () => local, labSignal())).rejects.toThrow();
  routes.collect.mockResolvedValueOnce({ report, receipt: proof("collect") });
  await expect(dispatchEntry(command("collect"), routes, () => local, labSignal())).rejects.toThrow();
  const revoked = vi
    .fn()
    .mockReturnValueOnce(local)
    .mockReturnValue({ ...local, enabled: false });
  await expect(dispatchEntry(command("collect"), routes, revoked, labSignal())).rejects.toThrow();
  routes.preflight.mockReturnValueOnce({ ...checkWriterLimits(sizes), warnings: ["rows"] });
  await expect(dispatchEntry(command("check"), routes, () => local, labSignal())).rejects.toThrow();
});
