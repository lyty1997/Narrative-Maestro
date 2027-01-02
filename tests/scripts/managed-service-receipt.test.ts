/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：用临时封存区与真实账本逐步中断收件、核验、准备和启动，区分双端完成和原号待查。
 */

import { generateKeyPairSync, randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { writerJournal } from "../../scripts/cross-machine/managed-writer-journal.ts";
import { wireBudget } from "../../scripts/cross-machine/managed-service-wire-io.ts";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough, Readable } from "node:stream";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { deviceRegistry } from "../../packages/core/src/services/cli-device.ts";
import type * as Dedicated from "../../scripts/cross-machine/dedicated.ts";
import { writerInstance } from "../../scripts/cross-machine/dedicated.ts";
import {
  candidateId,
  checkedWindow,
  labPolicy,
  proofHash,
  signLabRecord,
  verifyLabOperation,
  verifyLabReceipt,
  type LabAction
} from "../../scripts/cross-machine/lab-admission.ts";
import { currentCheck } from "../../scripts/cross-machine/lab-reservation.ts";
import { cleanupHash, verifiedCleanup } from "../../scripts/cross-machine/lab-soak.ts";
import { receiptOperations } from "../../scripts/cross-machine/managed-service-receipt.ts";
import { sealWorkbench } from "../../scripts/cross-machine/managed-service-receipt-supply.ts";
import { readSiteRelease } from "../../scripts/cross-machine/managed-site-files.ts";
import {
  initializeManagedWriter,
  ManagedWriter,
  type WriterHost
} from "../../scripts/cross-machine/managed-writer.ts";
import { writerCapacity } from "../../scripts/cross-machine/managed-writer-capacity.ts";
import { writerReceipt, type ConfirmDispatch } from "../../scripts/cross-machine/managed-writer-release.ts";
import { digest } from "../../scripts/native/package.ts";

const sandbox = vi.hoisted(() => ({ base: "" }));
vi.mock("../../scripts/cross-machine/managed-service-unit.ts", () => ({ servicePaths: sandbox }));
const hostKey = vi.hoisted(() => "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIA" + "Z".repeat(42));
vi.mock("../../scripts/cross-machine/dedicated.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof Dedicated>();
  const { inventory } = await import("../../scripts/cross-machine/lab.ts");
  const { digest } = await import("../../scripts/native/package.ts");
  return {
    ...actual,
    dedicatedSlot: inventory.refine(
      (s) =>
        s.hostKey === digest(hostKey) &&
        actual.dedicatedSlot.safeParse({
          ...s,
          hostKey: "a80cd622338b5ecedf8b1a137196f5132555015cbdbec8f8a44f013286d1fe51"
        }).success
    )
  };
});

const payload = Buffer.from("local workbench 原件\0", "utf8");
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
  hostKey: digest(hostKey),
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
  { ...binding, source, tools: hash(11), package: slot.packages.linux, workbench: digest(payload) },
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

const stage = command("stage"),
  start = command("start"),
  collect = command("collect");
const staged = verifyLabOperation(local, stage);
const candidate = candidateId(staged.claim);

function desktop(action: LabAction, evidence = candidate) {
  const op = verifyLabOperation(local, command(action));
  return signLabRecord(
    "desktop",
    {
      ...binding,
      run: slot.slot,
      request: op.requestHash,
      action,
      command: op.commandHash,
      result: "done",
      evidence
    },
    roles.desktop.privateKey
  );
}

function confirm(raw: Uint8Array, remainingMs = 30000): ConfirmDispatch {
  const op = verifyLabOperation(local, raw);
  return (nonce, check, signal) => {
    signal.throwIfAborted();
    const { request } = currentCheck(local, op, nonce, check);
    const proof = signLabRecord(
      "command",
      { ...binding, run: slot.slot, request: checkedWindow(request, remainingMs), action: "check" },
      roles.controller.privateKey
    );
    return Promise.resolve({ proof, remainingMs });
  };
}

function directory() {
  // Windows 的 TEMP 可能包含 8.3 别名。封存区必须从一开始就使用系统回读的完整路径。
  const base = realpathSync.native(mkdtempSync(join(tmpdir(), "receipt-")));
  onTestFinished(() => {
    rmSync(base, { force: true, recursive: true });
  });
  sandbox.base = base;
  const store = join(base, "candidates");
  mkdirSync(store, { mode: 0o700 });
  writeFileSync(join(base, "policy.json"), pack(local), { mode: 0o400 });
  const link = new AbortController();
  const source = {
    command: staged.commandHash,
    bytes: payload.length,
    limit: payload.length,
    signal: link.signal,
    check: vi.fn(() => {
      link.signal.throwIfAborted();
    }),
    open: vi.fn<() => Readable>(() => Readable.from([payload.subarray(0, 4), payload.subarray(4)]))
  };
  return { source, base, link, store, target: join(store, candidate) };
}
const linux = process.platform === "linux";
describe.runIf(linux)("164 本机封存", () => {
  it.each(["fresh", "cached"] as const)("受管收件 %s 缺少发布复核或未取得许可均不得签收", async (mode) => {
    const { source, target } = directory();
    const cached = mode === "cached";
    if (cached) await sealWorkbench(stage, source);
    // 模拟未跟新协议一起升级的调用方。故意遗漏钩子，或者仅返回空值。
    const confirmPublication = vi.fn<() => Promise<() => void>>();
    const received = { ...source, receiving: true as const, cached, confirmPublication };
    const missing = { ...received };
    Reflect.deleteProperty(missing, "confirmPublication");
    source.open.mockClear();
    await expect(sealWorkbench(stage, missing)).rejects.toThrow();
    expect(source.open).not.toHaveBeenCalled();
    await expect(sealWorkbench(stage, received)).rejects.toThrow();
    expect(confirmPublication).toHaveBeenCalledTimes(1);
    expect(existsSync(target)).toBe(cached);
    if (cached) expect(readFileSync(join(target, "workbench"))).toEqual(payload);
  });

  it("同一制品只读回原件，未选版、未预扣、未向对端签发", async () => {
    const { base, source, target } = directory();
    expect(await sealWorkbench(stage, source)).toEqual({ candidate, fresh: true });
    expect(readdirSync(base).sort()).toEqual(["candidates", "policy.json"]);
    expect(readdirSync(target).sort()).toEqual(["cross.json", "native.json", "workbench"]);
    expect(readFileSync(join(target, "workbench"))).toEqual(payload);
    expect(await sealWorkbench(stage, source)).toEqual({ candidate, fresh: false });
    expect(source.open).toHaveBeenCalledTimes(1);
    await expect(sealWorkbench(stage, { ...source, bytes: 1 })).rejects.toThrow();
    const original = join(target, "workbench");
    chmodSync(original, 0o600);
    writeFileSync(original, Buffer.alloc(payload.length));
    chmodSync(original, 0o400);
    await expect(sealWorkbench(stage, source)).rejects.toThrow();
    expect(source.open).toHaveBeenCalledTimes(1);
  });
  it.each(["check", "open", "reserve", "start", "query", "collect", "stop"] as const)(
    "不能用 %s 授权收件",
    async (action) => {
      const { store, source } = directory();
      const raw = command(action);
      await expect(
        sealWorkbench(raw, { ...source, command: verifyLabOperation(local, raw).commandHash })
      ).rejects.toThrow();
      expect(source.open).not.toHaveBeenCalled();
      expect(readdirSync(store)).toHaveLength(0);
    }
  );
  it("只收一份原清单，签名、已核准原号及本机大小均须满足", async () => {
    const { source, store } = directory();
    await expect(sealWorkbench(Buffer.concat([stage, stage]), source)).rejects.toThrow();
    await expect(sealWorkbench(stage, { ...source, command: hash(12) })).rejects.toThrow();
    await expect(sealWorkbench(stage, { ...source, limit: payload.length - 1 })).rejects.toThrow();
    await expect(sealWorkbench(stage, { ...source, bytes: 0 })).rejects.toThrow();
    const tampered = pack({ native, cross, controller, command: native });
    await expect(sealWorkbench(tampered, source)).rejects.toThrow();
    expect(source.open).not.toHaveBeenCalled();
    expect(readdirSync(store)).toEqual([]);
  });
  it.each([
    "short",
    "long",
    "same-size",
    "error",
    "before-eof",
    "abort",
    "revoke",
    "swapped",
    "swapped-file",
    "foreign-file",
    "busy"
  ] as const)("拒绝 %s，不覆盖现场、不发布、不重收", async (fault) => {
    const { source, base, store, target, link } = directory();
    const stream = new PassThrough();
    source.open.mockReturnValue(stream);
    const delivery = sealWorkbench(stage, source);
    const rejected = expect(delivery).rejects.toThrow();
    if (fault === "short") stream.end(payload.subarray(1));
    if (fault === "long") stream.end(Buffer.concat([payload, payload]));
    if (fault === "same-size") stream.end(Buffer.alloc(payload.length));
    if (fault === "error") stream.destroy(Error("断流"));
    if (fault === "before-eof") {
      stream.write(payload);
      stream.destroy();
    }
    if (fault === "abort") link.abort();
    if (fault === "revoke") {
      writeFileSync(join(base, "next"), pack({ ...local, revoked: [candidate] }), { mode: 0o400 });
      renameSync(join(base, "next"), join(base, "policy.json"));
      stream.end(payload);
    }
    if (fault === "swapped") {
      renameSync(join(store, ".incoming"), join(store, "old"));
      mkdirSync(join(store, ".incoming"), { mode: 0o700 });
      stream.end(payload);
    }
    if (fault === "swapped-file" || fault === "foreign-file") {
      const pending = join(store, ".incoming");
      const path = readdirSync(pending, { encoding: "utf8", recursive: true }).find((name) =>
        name.endsWith("workbench")
      );
      if (!path) throw Error("缺工作台临时文件");
      const file = join(pending, path);
      if (fault === "swapped-file") {
        renameSync(file, join(store, "original"));
        writeFileSync(file, Buffer.alloc(payload.length), { mode: 0o400 });
      } else writeFileSync(file + ".other", "foreign", { mode: 0o400 });
      stream.end(payload);
    }
    if (fault === "busy") {
      await expect(sealWorkbench(stage, source)).rejects.toThrow();
      stream.end();
    }
    await rejected;
    expect(existsSync(target)).toBe(false);
    expect(existsSync(join(store, ".incoming"))).toBe(true);
    await expect(sealWorkbench(stage, { ...source, signal: new AbortController().signal })).rejects.toThrow();
    expect(source.open).toHaveBeenCalledTimes(1);
    expect(stream.destroyed).toBe(true);
  });
  it("既有候选目录为链接时不可借它覆盖其他原件", async () => {
    const { base, target, source } = directory();
    symlinkSync(base, target);
    await expect(sealWorkbench(stage, source)).rejects.toThrow();
    expect(source.open).not.toHaveBeenCalled();
  });
});

function deferred() {
  let unblock: () => void = () => {
    throw Error("未就绪");
  };
  const until = new Promise<void>((resolve) => {
    unblock = () => {
      resolve();
    };
  });
  return { until, unblock };
}
function noUse(): never {
  throw Error("不得提前运行收尾");
}
async function rig() {
  const { source, base, link, target } = directory();
  if (linux) await sealWorkbench(stage, source);
  else {
    mkdirSync(target, { mode: 0o700 });
    writeFileSync(join(target, "native.json"), pack(native));
    writeFileSync(join(target, "cross.json"), pack(cross));
    writeFileSync(join(target, "workbench"), payload);
  }
  initializeManagedWriter(base, local);
  let policy = local;
  const prepare = vi.fn(() =>
    Promise.resolve({
      run: slot.slot,
      pack: { build: "windows", round: 1, sha256: slot.packages.windows },
      a: { account: randomUUID(), tenant: randomUUID() },
      b: { account: randomUUID(), tenant: randomUUID() }
    })
  );
  const launch = vi.fn<WriterHost["launch"]>(() => Promise.resolve());
  const contain = vi.fn();
  const host: WriterHost = {
    capacity: writerCapacity,
    site: () => ({
      local: policy,
      instance: writerInstance,
      address: slot.writer,
      hostKey: slot.hostKey,
      manager: local.writerManager,
      runner: local.writerRunner,
      isolated: true,
      stopped: false,
      service: {
        uid: 1001,
        gid: 1001,
        name: slot.linux.user,
        dir: "/home/" + slot.linux.user,
        shell: "/usr/sbin/nologin"
      }
    }),
    idle: () => true,
    measure: (id) => readSiteRelease(base, policy, id),
    read: () => ({
      registry: deviceRegistry(JSON.stringify({ transportUid: 1002, devices: [] })),
      keys: "",
      history: undefined,
      hostKey,
      port: 22,
      pending: [],
      disabled: [],
      expired: 0
    }),
    exclusive: (fn) => fn(),
    prepare,
    launch,
    contain,
    stopped: noUse,
    remove: noUse,
    disabledRows: noUse,
    archive: noUse,
    freeze: noUse,
    audit: noUse,
    release: noUse
  };
  const writer = new ManagedWriter(base, host, roles.writer.privateKey, () => ({
    bootId: writerInstance,
    uptimeMs: 100
  }));
  writer.restart();
  expect(writer.reserve(command("open")).fresh).toBe(true);
  expect(writer.reserve(command("reserve")).fresh).toBe(true);
  const current = () => policy;
  const ops = receiptOperations(writer, current, link.signal);
  const query = () => {
    const raw = command("query");
    const found = writer.reserve(raw);
    expect(found.fresh).toBe(false);
    return verifyLabReceipt(local, "writer", found.proof, verifyLabOperation(local, raw)).result;
  };
  return {
    ops,
    writer,
    journal: writerJournal(base, policy),
    link,
    prepare,
    launch,
    contain,
    current,
    query,
    stop: () => {
      policy = { ...local, enabled: false };
    },
    select: () => ops.stage(stage, confirm(stage)),
    begin: () => ops.start(start, stage, desktop("stage"), confirm(start))
  };
}
function collected(reverse = false) {
  const common = { devices: [hash(502), hash(503)], stopped: true, remaining: 0, unresolved: 0 };
  const a = { ...common, production: true, workbench: true, charged: 0, active: 0, archiveVerified: true };
  const b = {
    ...common,
    devices: reverse ? [...common.devices].reverse() : common.devices,
    a: "revoked",
    b: "restored",
    uninstalled: 2
  };
  return {
    writer: {
      report: a,
      receipt: writerReceipt(
        local,
        verifyLabOperation(local, collect),
        roles.writer.privateKey,
        "done",
        cleanupHash("writer", a)
      )
    },
    desktop: { report: b, receipt: desktop("collect", cleanupHash("desktop", b)) }
  };
}

describe("164 固定程序核对原操作", () => {
  it("当前核验只对原号和随机量有效，领取和重复领取均不能当成完成", async () => {
    const r = await rig();
    const answer = r.ops.check(stage, hash(88));
    expect(() => currentCheck(local, staged, hash(87), answer)).toThrow();
    expect(() => r.ops.check(collect, hash(88))).toThrow();
    expect(() => r.ops.check(stage, "")).toThrow();
    expect((await r.select()).fresh).toBe(true);
    expect((await r.select()).fresh).toBe(false);
    const op = verifyLabOperation(local, start);
    const first = await r.begin();
    expect(verifyLabReceipt(local, "writer", first.proof, op).result).toBe("accepted");
    const replay = await r.begin();
    expect(verifyLabReceipt(local, "writer", replay.proof, op).result).toBe("hold");
    expect(r.query()).toBe("hold");
    expect(r.prepare).toHaveBeenCalledTimes(1);
    expect(r.launch).toHaveBeenCalledTimes(1);
  });
  it.each(["stale", "wrong", "time", "controller-stopped", "link-lost"] as const)(
    "拒绝启动前确认异常 %s，不可触发准备或执行",
    async (fault) => {
      const r = await rig();
      await r.select();
      const old = await confirm(start)(hash(101), r.ops.check(start, hash(101)), r.link.signal);
      const live: ConfirmDispatch = async (nonce, local, signal) => {
        const reply = await confirm(start)(nonce, local, signal);
        if (fault === "stale") return old;
        if (fault === "wrong") return { ...reply, proof: desktop("stage") };
        if (fault === "time") return { ...reply, remainingMs: reply.remainingMs + 1 };
        if (fault === "controller-stopped") r.stop();
        if (fault === "link-lost") r.link.abort();
        return reply;
      };
      await expect(r.ops.start(start, stage, desktop("stage"), live)).rejects.toThrow();
      expect(r.prepare).not.toHaveBeenCalled();
      expect(r.launch).not.toHaveBeenCalled();
      expect(r.query()).toBe("hold");
    }
  );
  it("清单与桌面回执必须来自同一选版，预扣凭据和不同候选均不能启动", async () => {
    const r = await rig();
    const selected = await r.select();
    for (const proof of [selected.proof, desktop("start"), desktop("stage", hash(93))])
      await expect(r.ops.start(start, stage, proof, confirm(start))).rejects.toThrow();
    expect(r.prepare).not.toHaveBeenCalled();
    expect(r.launch).not.toHaveBeenCalled();
  });
  it.each(["选择", "确认", "启动"] as const)(
    "首帧耗时和%s日志写入合计超时，原事务必须回滚",
    async (phase) => {
      const r = await rig();
      if (phase === "启动") await r.select();
      const now = performance.now.bind(performance);
      let offset = 0,
        writes = 0;
      const clock = vi.spyOn(performance, "now").mockImplementation(() => now() + offset);
      const prepare = Reflect.get(DatabaseSync.prototype, "prepare");
      const statement = vi.spyOn(DatabaseSync.prototype, "prepare").mockImplementation(function (
        this: DatabaseSync,
        sql: string
      ) {
        if (sql.startsWith("UPDATE selections SET ") && ++writes === (phase === "确认" ? 2 : 1))
          offset += 26000;
        return prepare.call(this, sql);
      });
      try {
        const window = wireBudget(r.link.signal).normal;
        offset = 5000;
        const op = receiptOperations(r.writer, r.current, window.signal, window.check);
        const result =
          phase === "启动"
            ? op.start(start, stage, desktop("stage"), confirm(start))
            : op.stage(stage, confirm(stage));
        await expect(result).rejects.toThrow();
        expect(offset).toBe(31000);
        const saved = r.journal.selected();
        if (phase === "选择") expect(saved).toBeUndefined();
        else expect(saved).toMatchObject({ staged: phase === "启动", start: null });
        expect(r.prepare).not.toHaveBeenCalled();
        expect(r.launch).not.toHaveBeenCalled();
      } finally {
        statement.mockRestore();
        clock.mockRestore();
      }
    }
  );

  it("最后复核策略期间耗尽更短的控制端许可，登记前拒绝", async () => {
    const r = await rig();
    await r.select();
    const now = performance.now.bind(performance);
    let offset = 0,
      checking = false,
      delivered = false;
    const clock = vi.spyOn(performance, "now").mockImplementation(() => now() + offset);
    try {
      const ops = receiptOperations(
        r.writer,
        () => {
          if (checking) offset = 12000;
          return r.current();
        },
        r.link.signal
      );
      r.launch.mockImplementationOnce((_input, fence) => {
        checking = true;
        fence.check();
        delivered = true;
        return Promise.resolve();
      });
      await expect(ops.start(start, stage, desktop("stage"), confirm(start, 10000))).rejects.toThrow();
      expect(offset).toBe(12000);
      expect(delivered).toBe(false);
      expect(r.contain).toHaveBeenCalledOnce();
    } finally {
      clock.mockRestore();
    }
  });

  it("进入流程前已经消耗的时间也计入登记前的同步检查", async () => {
    const r = await rig();
    await r.select();
    let elapsed = 5000,
      opened = false;
    const ops = receiptOperations(
      r.writer,
      () => {
        if (elapsed >= 30000) throw Error("入口期限已到");
        return r.current();
      },
      r.link.signal
    );
    r.launch.mockImplementationOnce((_input, fence) => {
      fence.check();
      elapsed += 26000;
      fence.check();
      opened = true;
      return Promise.resolve();
    });
    await expect(ops.start(start, stage, desktop("stage"), confirm(start))).rejects.toThrow();
    expect(r.launch).toHaveBeenCalledOnce();
    expect(opened).toBe(false);
    expect(r.contain).toHaveBeenCalledOnce();
  });

  it("启动已取得末次签名，断线后不得再打开尚未交付的登记入口", async () => {
    const r = await rig();
    await r.select();
    const waiting = deferred(),
      resume = deferred();
    let opened = false;
    r.launch.mockImplementationOnce(async (_input, fence) => {
      waiting.unblock();
      await resume.until;
      fence.check();
      opened = true;
    });
    const run = vi.spyOn(r.writer, "start");
    const rejected = expect(r.begin()).rejects.toThrow();
    await waiting.until;
    r.link.abort();
    await rejected;
    const tracked: unknown = run.mock.results[0]?.value;
    resume.unblock();
    await expect(tracked).rejects.toThrow();
    expect(opened).toBe(false);
    expect(r.contain).toHaveBeenCalledOnce();
    expect(r.query()).toBe("hold");
  });
  it.each(["prepare", "launch"] as const)("在 %s 的真实等待点退出，只回待查，不重投", async (phase) => {
    const r = await rig();
    await r.select();
    const waiting = deferred(),
      resume = deferred();
    const original = r.prepare.getMockImplementation();
    if (!original) throw Error("缺少准备夹具");
    if (phase === "prepare")
      r.prepare.mockImplementationOnce(async () => {
        waiting.unblock();
        await resume.until;
        return original();
      });
    else
      r.launch.mockImplementationOnce(async () => {
        waiting.unblock();
        await resume.until;
      });
    const run = vi.spyOn(r.writer, "start");
    const request = r.begin();
    const rejected = expect(request).rejects.toThrow();
    await waiting.until;
    r.link.abort();
    await rejected;
    expect(r.query()).toBe("hold");
    const tracked: unknown = run.mock.results[0]?.value;
    resume.unblock();
    if (phase === "prepare") {
      await expect(tracked).rejects.toThrow();
      expect(r.contain).toHaveBeenCalledOnce();
      expect(r.launch).not.toHaveBeenCalled();
    } else {
      await expect(tracked).resolves.toMatchObject({ fresh: true });
      const retry = receiptOperations(r.writer, r.current, new AbortController().signal);
      expect((await retry.start(start, stage, desktop("stage"), confirm(start))).fresh).toBe(false);
      expect(r.launch).toHaveBeenCalledOnce();
    }
    expect(r.prepare).toHaveBeenCalledOnce();
    expect(r.query()).toBe("hold");
  });
  it.each(["prepare", "launch"] as const)("固定执行器在 %s 报错，原号待查且不能重做", async (phase) => {
    const r = await rig();
    await r.select();
    r[phase].mockRejectedValueOnce(Error("子进程退出"));
    await expect(r.begin()).rejects.toThrow();
    expect(r.query()).toBe("hold");
    await expect(r.begin()).rejects.toThrow();
    expect(r.contain).toHaveBeenCalledOnce();
    expect(r.prepare).toHaveBeenCalledOnce();
    expect(r.launch).toHaveBeenCalledTimes(phase === "prepare" ? 0 : 1);
  });
  it("核验被省略或重放上一个挑战，即使本地返回已签名结果也不能交付", async () => {
    const r = await rig();
    const result = {
      fresh: true,
      proof: writerReceipt(local, staged, roles.writer.privateKey, "done", candidate)
    };
    const override = vi.spyOn(r.writer, "stage");
    override.mockResolvedValueOnce(result);
    await expect(r.select()).rejects.toThrow();
    override.mockImplementationOnce(async (raw, confirm) => {
      const nonce = hash(200);
      const initial = r.writer.check(raw, nonce);
      await confirm(nonce, initial, r.link.signal);
      await confirm(nonce, initial, r.link.signal);
      return result;
    });
    await expect(r.select()).rejects.toThrow();
    expect(r.query()).toBe("hold");
  });
  it("准备完成后再次确认若被拒绝，不得启动及重投", async () => {
    const r = await rig();
    await r.select();
    const refresh: ConfirmDispatch = async (nonce, current, signal) => {
      const reply = await confirm(start)(nonce, current, signal);
      if (r.prepare.mock.calls.length > 0) return { ...reply, remainingMs: 1 };
      return reply;
    };
    await expect(r.ops.start(start, stage, desktop("stage"), refresh)).rejects.toThrow();
    await expect(r.begin()).rejects.toThrow();
    expect(r.prepare).toHaveBeenCalledOnce();
    expect(r.launch).not.toHaveBeenCalled();
    expect(r.query()).toBe("hold");
  });
  it("当次确认断开立即取消等待，晚到签名无效", async () => {
    const r = await rig();
    const pending = deferred(),
      wake = deferred();
    let aborted = false;
    const s = r.ops.stage(stage, async (nonce, answer, signal) => {
      const ok = await confirm(stage)(nonce, answer, signal);
      signal.addEventListener(
        "abort",
        () => {
          aborted = true;
        },
        { once: true }
      );
      pending.unblock();
      await wake.until;
      return ok;
    });
    const fail = expect(s).rejects.toThrow();
    await pending.until;
    r.link.abort();
    await fail;
    expect(aborted).toBe(true);
    wake.unblock();
    expect(r.query()).toBe("hold");
  });
  it("只有真正核清两端的原 collect 能进入结算，签名相符也不能越过本机清账", async () => {
    const r = await rig();
    const done = collected();
    const call = vi.spyOn(r.writer, "finish");
    expect(() => r.ops.finish(collect, collected(true))).toThrow();
    expect(() => r.ops.finish(command("retire"), done)).toThrow();
    expect(() =>
      r.ops.finish(collect, { ...done, desktop: { ...done.desktop, receipt: desktop("stage") } })
    ).toThrow();
    expect(call).not.toHaveBeenCalled();
    expect(() => r.ops.finish(collect, done)).toThrow();
    expect(call).toHaveBeenCalledOnce();
    expect(r.query()).toBe("hold");
    const receipt = verifiedCleanup(local, collect, done);
    call.mockReturnValueOnce({ ...receipt, proof: hash(22) }).mockReturnValueOnce(receipt);
    expect(() => r.ops.finish(collect, done)).toThrow();
    expect(r.ops.finish(collect, done)).toEqual(receipt);
  });
});
