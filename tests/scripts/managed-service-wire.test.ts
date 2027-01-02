/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：核实冷启动和双向问答，真实流转发、暂存、失联和路由跨阶段拒绝。
 */
import { once } from "node:events";
import { createServer } from "node:net";
import { initializeLabLedger, LabLedger, type LedgerStatus } from "../../scripts/cross-machine/lab-ledger.ts";
import { initializeSoakQueue, SoakQueue } from "../../scripts/cross-machine/lab-controller.ts";
import { exchangeWriterBytes } from "../../scripts/cross-machine/controller-channel.ts";
import { controllerWriter, type WriterLink } from "../../scripts/cross-machine/controller-writer.ts";
import { confirmRound } from "../../scripts/cross-machine/controller-round.ts";
import { entryOutput } from "../../scripts/cross-machine/managed-service-entry-envelope.ts";
import { parseHistory } from "../../scripts/cross-machine/removal-history.ts";
import { baseline } from "../../scripts/cross-machine/managed-writer-retirement.ts";
import { writerJournal } from "../../scripts/cross-machine/managed-writer-journal.ts";
import { writerAdmission } from "../../scripts/cross-machine/managed-service-wire-admission.ts";
import { receiveEntry } from "../../scripts/cross-machine/managed-service-entry-channel.ts";
import { wireDispatch } from "../../scripts/cross-machine/managed-service-wire-dispatch.ts";
import {
  ledgerSnapshotReader,
  verifyLedgerSnapshot
} from "../../scripts/cross-machine/managed-service-wire-status.ts";
import { wireBudget, wireReader } from "../../scripts/cross-machine/managed-service-wire-io.ts";
import {
  encodeWire,
  isWireQuestion,
  wireReply
} from "../../scripts/cross-machine/managed-service-wire-format.ts";
import {
  writerPrecommit,
  type WritePermit
} from "../../scripts/cross-machine/managed-service-wire-precommit.ts";
import { verifyStopped, type StopProgress } from "../../scripts/cross-machine/managed-service-wire-stop.ts";
import { relayEntry } from "../../scripts/cross-machine/managed-service-wire-relay.ts";
import { guard } from "../../scripts/cross-machine/lab.ts";
import { generateKeyPairSync, randomBytes, randomUUID } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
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
import {
  checkWriterAction,
  currentCheck,
  reservationFor,
  type WriterCheck
} from "../../scripts/cross-machine/lab-reservation.ts";
import { cleanupHash } from "../../scripts/cross-machine/lab-soak.ts";
import { readSiteRelease } from "../../scripts/cross-machine/managed-site-files.ts";
import {
  initializeManagedWriter,
  ManagedWriter,
  type WriterHost
} from "../../scripts/cross-machine/managed-writer.ts";
import { writerCapacity } from "../../scripts/cross-machine/managed-writer-capacity.ts";
import { writerReceipt, type ConfirmDispatch } from "../../scripts/cross-machine/managed-writer-release.ts";
import { digest } from "../../scripts/native/package.ts";

const sandbox = vi.hoisted(() => ({ base: "", socket: "" }));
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

const payload = Buffer.from("隔离工作台\0".repeat(18000));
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
const requestFields = {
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
} as const;
const controller = signLabRecord("controller", requestFields, roles.controller.privateKey);
function command(action: LabAction, claim = controller, run = slot.slot, second = cross) {
  return pack({
    native,
    cross: second,
    controller: claim,
    command: signLabRecord(
      "command",
      {
        ...binding,
        run,
        request: proofHash(claim),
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

function confirm(raw: Uint8Array): ConfirmDispatch {
  const op = verifyLabOperation(local, raw);
  return (nonce, check, signal) => {
    signal.throwIfAborted();
    const { request } = currentCheck(local, op, nonce, check);
    const remainingMs = 30000;
    const proof = signLabRecord(
      "command",
      { ...binding, run: slot.slot, request: checkedWindow(request, remainingMs), action: "check" },
      roles.controller.privateKey
    );
    return Promise.resolve({ proof, remainingMs });
  };
}

vi.mock("../../scripts/cross-machine/managed-service-entry-policy.ts", () => ({
  get entrySocket() {
    return sandbox.socket;
  }
}));
vi.mock("../../apps/api/src/cli/peer.ts", () => ({
  peerUid: (s: { pending: boolean; server?: unknown }) => Promise.resolve(s.server ? 911 : 0)
}));
const raw = (action: LabAction) => JSON.parse(command(action).toString()) as unknown;
const supply = encodeWire({ op: "supply", raw: raw("stage"), bytes: payload.length });

function permit(input: Uint8Array, owner?: { queue: SoakQueue; expected: LedgerStatus }): WritePermit {
  const key = roles.controller.privateKey;
  return (phase, nonce, writer) =>
    owner
      ? owner.queue.confirmWrite(input, phase, nonce, writer, key, owner.expected)
      : writerPrecommit(local, input, phase, nonce, writer, key);
}

function intent(action: "open" | "reserve" | "stop", input = command(action)) {
  const raw: unknown = JSON.parse(input.toString());
  return encodeWire({
    op: action,
    raw,
    ...(action === "stop" ? { nonce: randomBytes(32).toString("hex") } : {})
  });
}

// 直接驱动受管入口做文件故障注入。只在收到 ready 后写原件，开批、预扣同样逐次应答。
async function writeAtSite(
  routes: ReturnType<typeof wireDispatch>,
  frame: Buffer,
  active: AbortSignal,
  data?: Buffer | PassThrough
) {
  const source = data instanceof PassThrough ? data : new PassThrough();
  const reader = wireReader(source);
  source.write(frame);
  try {
    const { request } = await reader.first(active);
    guard(request);
    const answer = permit(pack(request.raw));
    const send = (line: Buffer) => {
      const message = wireReply(request.op, line);
      if ("ready" in message) {
        guard(request.op === "supply" && data);
        if (Buffer.isBuffer(data)) {
          if (data.length < request.bytes) source.end(data);
          else source.write(data);
        }
      } else {
        guard(isWireQuestion(message) && "phase" in message);
        source.write(encodeWire(answer(message.phase, message.nonce, message.writer)));
      }
      return Promise.resolve();
    };
    const budget = wireBudget(active);
    return wireReply(
      request.op,
      await routes.framed(request, reader, send, request.op === "supply" ? budget.supply : budget.normal)
    );
  } finally {
    source.destroy();
  }
}

function noUse(): never {
  throw Error("不得提前运行收尾");
}

function fixtureIdentity(policy = local) {
  return {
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
  };
}

function rig() {
  const base = realpathSync.native(mkdtempSync(join(tmpdir(), "wi-")));
  sandbox.base = base;
  sandbox.socket = join(base, "local");
  onTestFinished(() => {
    rmSync(base, { recursive: true, force: true });
  });
  const store = join(base, "candidates");
  mkdirSync(store, { mode: 0o700 });
  mkdirSync(join(base, "intake"), { mode: 0o700 });
  writeFileSync(join(base, "policy.json"), pack(local), { mode: 0o400 });
  const link = new AbortController();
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
    site: () => fixtureIdentity(policy),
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
  const now = () => ({ bootId: writerInstance, uptimeMs: 100 });
  const ledger = new LabLedger(base, 1, now);
  const journal = writerJournal(base, local);
  const hold = vi.fn(() => {
    ledger.stop();
  });
  const view = vi.fn(() => hash(33));
  const snapshot = ledgerSnapshotReader(() => host.site(), ledger, roles.writer.privateKey);
  const gate = writerAdmission(local, { inspect: view, hold, ledger, journal, snapshot });
  gate.recover();
  const routes = wireDispatch(writer, () => policy, gate);
  const target = join(store, candidate);
  const admission = (input: PassThrough) => writeAtSite(routes, supply, link.signal, input);
  const upload = (data: Buffer = payload, frame = supply) => writeAtSite(routes, frame, link.signal, data);
  const reserve = async () => {
    for (const action of ["open", "reserve"] as const)
      expect(await writeAtSite(routes, intent(action), link.signal)).toHaveProperty("fresh", true);
  };
  // 此处只模拟写作机完成退役后的本地原件。控制队列不持有本机对象，
  // 双端收据、查回、结算与新状态须通过与冷启动相同的实际帧往返。
  function retired() {
    const ids: [string, string] = [randomUUID(), randomUUID()];
    ids.sort();
    const removed = ids.map((deviceId, i) => ({
      deviceId,
      fingerprint: "SHA256:" + (i ? "B" : "A") + "A".repeat(42)
    }));
    const stamp = "2026-12-01T11:22:33.123456Z";
    const body = {
      machine: writerInstance,
      run: slot.slot,
      rows: removed.map((ref) => ({ ...ref, created: stamp, disabled: stamp }))
    };
    const history = parseHistory(
      JSON.stringify({ ...body, sha256: digest(JSON.stringify(body)) }),
      writerInstance
    );
    const prior = host.read();
    const registry = deviceRegistry(JSON.stringify({ ...prior.registry, removed }));
    const final = { ...prior, registry, history };
    vi.spyOn(host, "read").mockReturnValue(final);
    const devices: [string, string] = [digest(slot.slot + ":" + ids[0]), digest(slot.slot + ":" + ids[1])];
    journal.update(1, staged.requestHash, (row) => {
      guard(row.running && !row.retire);
      row.retire = verifyLabOperation(local, command("retire")).commandHash;
      row.devices = devices;
      row.archive = baseline(final);
      row.collect = verifyLabOperation(local, collect).commandHash;
      row.cleared = true;
    });
    return collected(false, devices).desktop;
  }
  return {
    store,
    retired,
    target,
    link,
    ledger,
    writer,
    gate,
    root: join(base, "intake"),
    restart() {
      writer.restart();
      const restarted = new LabLedger(base, 1, now);
      const reopened = writerAdmission(local, {
        ledger: restarted,
        snapshot: ledgerSnapshotReader(() => host.site(), restarted, roles.writer.privateKey),
        journal: writerJournal(base, local),
        inspect: view,
        hold
      });
      reopened.recover();
      return wireDispatch(writer, () => policy, reopened);
    },
    journal,
    view,
    hold,
    routes,
    admission,
    upload,
    reserve,
    prepare,
    launch,
    contain,
    stop() {
      policy = { ...local, enabled: false };
    }
  };
}
function collected(reverse = false, devices = [hash(502), hash(503)]) {
  const common = { devices, stopped: true, remaining: 0, unresolved: 0 };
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

type Rig = ReturnType<typeof rig>;
async function channel(site: Rig) {
  const errors: unknown[] = [];
  const tasks: Promise<void>[] = [];
  let peer: Readable | undefined;
  const server = createServer({ pauseOnConnect: true, allowHalfOpen: true }, (socket) => {
    peer = socket;
    const job = receiveEntry(socket, 911, site.link.signal, site.routes.legacy, site.routes.framed);
    tasks.push(
      job.catch((error: unknown) => {
        errors.push(error);
      })
    );
  });
  server.listen(sandbox.socket);
  await once(server, "listening");
  onTestFinished(async () => {
    site.link.abort();
    server.close();
    await once(server, "close");
    await Promise.all(tasks);
  });
  async function exchange(input: Buffer) {
    const output = new PassThrough();
    await relayEntry(
      Readable.from([input.subarray(0, 3), input.subarray(3)]),
      output,
      site.link.signal,
      () => {
        site.link.signal.throwIfAborted();
      }
    );
    return output.read() as Buffer;
  }
  async function write(op: "supply" | "open" | "reserve", owner?: Parameters<typeof permit>[1]) {
    const answer = permit(op === "supply" ? stage : command(op), owner);
    const output = await controllerLink(site).exchange(
      op === "supply" ? supply : intent(op),
      site.link.signal,
      (line) => {
        const q = wireReply(op, line);
        guard(isWireQuestion(q) && "phase" in q);
        return encodeWire(answer(q.phase, q.nonce, q.writer));
      }
    );
    return wireReply(op, output);
  }
  async function dispatch(
    op: "stage" | "start",
    fault?:
      | "old"
      | "disconnect"
      | "early"
      | "desktop"
      | "late"
      | "after-preparation"
      | "eof-prepare"
      | "eof-launch",
    confirmFor = confirm,
    duringLaunch?: (remote: PassThrough, local: Readable) => void
  ) {
    const send = new PassThrough(),
      receive = new PassThrough();
    const failed = new AbortController();
    const end = AbortSignal.any([site.link.signal, failed.signal, AbortSignal.timeout(5000)]);
    if (duringLaunch) {
      site.launch.mockImplementationOnce(async (_input, fence) => {
        const socket = peer;
        guard(socket);
        fence.check();
        const lost = once(socket, "end", { signal: AbortSignal.timeout(500) });
        duringLaunch(send, socket);
        // 半关闭须送达服务。旧路径未观察读端时也要继续真正的登记检查，不能靠超时制造拒绝。
        await lost.catch((err: unknown) => {
          if (!(err instanceof Error && err.name === "AbortError")) throw err;
        });
        await new Promise<void>((resolve) => setImmediate(resolve));
        fence.check();
        opened();
      });
    }
    const task = relayEntry(send, receive, end, () => {
      end.throwIfAborted();
    });
    const complete = task.finally(() => {
      receive.end();
    });
    void complete.catch(() => undefined);
    const row =
      op === "stage"
        ? { op, raw: raw(op) }
        : {
            op,
            raw: raw(op),
            stage: raw("stage"),
            desktop: desktop("stage", fault === "desktop" ? hash(99) : candidate)
          };
    send.write(encodeWire(row));
    const response = wireReader(receive);
    let previous: Buffer | undefined;
    const nonces = new Set<string>();
    try {
      for (;;) {
        const received = wireReply(op, await response.line(end));
        if (!("nonce" in received)) {
          guard("proof" in received && "fresh" in received && nonces.size > 0);
          send.end();
          await complete;
          await response.end(end);
          return verifyLabReceipt(local, "writer", received.proof, verifyLabOperation(local, command(op)));
        }
        guard(!nonces.has(received.nonce));
        nonces.add(received.nonce);
        if (fault === "disconnect" || (fault === "after-preparation" && site.prepare.mock.calls.length > 0))
          failed.abort();
        if (fault === "late") site.stop();
        const proof = await confirmFor(op === "stage" ? stage : start)(received.nonce, received.writer, end);
        const reply = encodeWire(proof);
        if ((fault === "eof-prepare" && nonces.size === 2) || (fault === "eof-launch" && nonces.size === 3))
          send.end(reply);
        else if (fault === "early") send.write(Buffer.concat([reply, reply]));
        else send.write(fault === "old" && previous ? previous : reply);
        previous = reply;
      }
    } finally {
      failed.abort();
      send.destroy();
      receive.destroy();
      await Promise.allSettled([complete]);
    }
  }
  const opened = vi.fn();
  return { errors, exchange, write, dispatch, opened };
}

const linux = process.platform === "linux";
describe.runIf(linux)("写作机收件和当轮复核", () => {
  it("冷启动按阶段收存、预检、开批、预扣、双方核对与启动，查回不能代替完整回收", async () => {
    const site = rig();
    const { exchange, write, dispatch } = await channel(site);
    const before = site.ledger.status();
    await expect(exchange(command("check"))).rejects.toThrow();
    expect(readdirSync(site.store)).toEqual([]);
    expect(await write("supply")).toEqual({ candidate, fresh: true });
    expect(await write("supply")).toEqual({ candidate, fresh: false });
    expect(site.ledger.status()).toEqual(before);
    expect(site.journal.inventory().count).toBe(0);
    expect(site.prepare).not.toHaveBeenCalled();
    expect(site.launch).not.toHaveBeenCalled();
    await exchange(command("check"));
    await write("open");
    await write("reserve");
    const dst = wireReply(
      "check",
      await exchange(encodeWire({ op: "check", raw: raw("stage"), nonce: hash(35) }))
    );
    guard("status" in dst);
    expect(currentCheck(local, staged, hash(35), dst).request).toMatch(/^[a-f0-9]{64}$/u);
    expect((await dispatch("stage")).result).toBe("done");
    await expect(dispatch("start", "desktop")).rejects.toThrow();
    expect(site.prepare).not.toHaveBeenCalled();
    expect((await dispatch("start")).result).toBe("accepted");
    expect(site.prepare).toHaveBeenCalledTimes(1);
    expect(site.launch).toHaveBeenCalledTimes(1);
    await expect(
      exchange(encodeWire({ op: "finish", raw: raw("collect"), evidence: collected() }))
    ).rejects.toThrow();
    const found = site.writer.reserve(command("query"));
    expect(
      verifyLabReceipt(local, "writer", found.proof, verifyLabOperation(local, command("query"))).result
    ).toBe("hold");
    expect(site.ledger.status()).toMatchObject({ rounds: 1, pendingRun: slot.slot });
  });

  it.each(["eof-prepare", "eof-launch"] as const)("合法应答同批结束 %s 不得继续交付", async (fault) => {
    const site = rig();
    await site.upload();
    await site.reserve();
    const { dispatch } = await channel(site);
    await dispatch("stage");
    await expect(dispatch("start", fault)).rejects.toThrow();
    await vi.waitFor(() => {
      expect(site.contain).toHaveBeenCalledOnce();
    });
    expect(site.prepare).toHaveBeenCalledTimes(fault === "eof-prepare" ? 0 : 1);
    expect(site.launch).not.toHaveBeenCalled();
    expect(site.journal.inventory().last?.running).toBe(false);
  });

  it.each(["local-eof", "relay-eof", "relay-error"] as const)(
    "最后一次确认后 %s 未交付的登记必须停止，不能留下运行态",
    async (fault) => {
      const site = rig();
      await site.upload();
      await site.reserve();
      const { dispatch, opened } = await channel(site);
      await dispatch("stage");
      const launched = dispatch("start", undefined, confirm, (remote, local) => {
        if (fault === "local-eof") local.push(null);
        else if (fault === "relay-eof") remote.end();
        else remote.destroy(Error("测试链路结束"));
      });
      await expect(launched).rejects.toThrow();
      await vi.waitFor(() => {
        expect(site.contain).toHaveBeenCalledOnce();
      });
      expect(site.launch).toHaveBeenCalledOnce();
      expect(opened).not.toHaveBeenCalled();
      expect(site.journal.inventory().last?.running).toBe(false);
      expect(site.ledger.status()).toMatchObject({ rounds: 1, stopped: "manual", pendingRun: slot.slot });
    }
  );

  it.each(["old", "early", "disconnect", "late"] as const)(
    "确认时 %s 不能派发、重扣或丢掉未完成记账",
    async (fault) => {
      const site = rig();
      await site.upload();
      await site.reserve();
      const { dispatch } = await channel(site);
      await expect(dispatch("stage", fault)).rejects.toThrow();
      expect(site.journal.inventory().count).toBe(0);
      expect(site.ledger.status()).toMatchObject({ rounds: 1, pendingRun: slot.slot });
      expect(site.prepare).not.toHaveBeenCalled();
    }
  );

  it.each(["short", "suffix", "digest", "extra", "aborted", "timeout"] as const)(
    "首次交付 %s，未发布且保留未明原件",
    async (fault) => {
      const site = rig();
      const input = new PassThrough();
      const task = site.admission(input);
      const denied = expect(task).rejects.toThrow();
      await vi.waitFor(() => {
        expect(existsSync(join(site.store, ".incoming"))).toBe(true);
      });
      if (fault === "aborted") input.destroy(Error("lost"));
      else if (fault === "timeout") site.link.abort();
      else if (fault === "short") input.end(payload.subarray(1));
      else
        input.write(
          fault === "digest"
            ? Buffer.alloc(payload.length)
            : Buffer.concat([payload, fault === "extra" ? supply : Buffer.of(0)])
        );
      await denied;
      input.destroy();
      expect(site.hold).toHaveBeenCalledTimes(1);
      expect(readdirSync(site.store)).toEqual([".incoming"]);
      expect(site.ledger.status()).toMatchObject({ rounds: 0, batches: 0, stopped: "manual" });
    }
  );

  it("重复收件仍核对完整流，截断、尾随、同长换内容都不覆盖已封存原件", async () => {
    const site = rig();
    expect(await site.upload()).toEqual({ candidate, fresh: true });
    await expect(site.upload(payload.subarray(1))).rejects.toThrow();
    await expect(site.upload(Buffer.alloc(payload.length))).rejects.toThrow();
    await expect(site.upload(Buffer.concat([payload, Buffer.of(10)]))).rejects.toThrow();
    expect(await site.upload()).toEqual({ candidate, fresh: false });
    // 按完整字节比较，避免对大 Buffer 的每个数值属性递归做断言。
    expect(readFileSync(join(site.target, "workbench")).equals(payload)).toBe(true);
    expect(site.hold).not.toHaveBeenCalled();
    expect(site.ledger.status().rounds).toBe(0);
  });
  it("三份无归属记录的旧目录不能用来续收，保留全部现场", async () => {
    const site = rig();
    for (const k of [97, 98, 99]) mkdirSync(join(site.store, hash(k)), { mode: 0o700 });
    await expect(site.upload()).rejects.toThrow();
    expect(readdirSync(site.store)).toEqual([97, 98, 99].map(hash));
    expect(site.hold).toHaveBeenCalledOnce();
  });
  it("未完流互斥，开批不能抢跑，收件中本机停用不得发布", async () => {
    const site = rig();
    const source = new PassThrough();
    const unsealed = site.admission(source);
    await vi.waitFor(() => {
      expect(existsSync(join(site.store, ".incoming"))).toBe(true);
    });
    await expect(site.upload()).rejects.toThrow();
    await expect(writeAtSite(site.routes, intent("open"), site.link.signal)).rejects.toThrow();
    site.ledger.stop();
    source.write(payload);
    await expect(unsealed).rejects.toThrow();
    expect(site.ledger.status()).toMatchObject({ rounds: 0, batches: 0 });
    expect(existsSync(site.target)).toBe(false);
  });
});
describe.runIf(linux)("收件记录先于预扣", () => {
  it.each(["receiving", "sealed", "restart"])("%s 时同号换批的停机不能中断已受理的原请求", async (phase) => {
    const site = rig();
    const other = signLabRecord(
      "controller",
      { ...requestFields, batch: id(53) },
      roles.controller.privateKey
    );
    const wrong = command("stop", other);
    expect(verifyLabOperation(local, wrong).claim.batch).not.toBe(requestFields.batch);
    const stream = new PassThrough();
    const result = site.admission(stream);
    try {
      await vi.waitFor(() => {
        expect(existsSync(join(site.store, ".incoming"))).toBe(true);
      });
      if (phase !== "receiving") {
        stream.write(payload);
        await result;
      }
      const routes = phase === "restart" ? site.restart() : site.routes;
      await expect(routes.legacy(wrong, site.link.signal)).rejects.toThrow();
      expect(site.ledger.status()).toMatchObject({ stopped: null, batches: 0, rounds: 0 });
      if (phase === "receiving") {
        stream.write(payload);
        await result;
      }
      await writeAtSite(routes, intent("open"), site.link.signal);
      await routes.legacy(command("stop"), site.link.signal);
      expect(site.ledger.status()).toMatchObject({ stopped: "manual", batches: 1, rounds: 0 });
    } finally {
      stream.destroy();
      await Promise.allSettled([result]);
    }
  });

  it("收件后重启复核同一原件，开批预扣只读原记录且同号不重扣", async () => {
    const site = rig();
    expect(await site.upload()).toEqual({ candidate, fresh: true });
    const file = join(site.root, "01.json");
    const before = readFileSync(file);
    expect(JSON.parse(before.toString())).toEqual({
      generation: 1,
      sequence: 1,
      run: slot.slot,
      request: staged.requestHash,
      candidate
    });
    const reboot = site.restart();
    await writeAtSite(reboot, intent("open"), site.link.signal);
    await writeAtSite(reboot, intent("reserve"), site.link.signal);
    await expect(writeAtSite(reboot, intent("reserve"), site.link.signal)).rejects.toThrow();
    expect(site.writer.reserve(command("query")).fresh).toBe(false);
    expect(site.ledger.status()).toMatchObject({ batches: 1, rounds: 1, pendingRun: slot.slot });
    expect(readFileSync(file)).toEqual(before);
    expect(site.journal.inventory().count).toBe(0);
    expect(site.prepare).not.toHaveBeenCalled();
    await expect(site.upload()).rejects.toThrow();
    expect(site.hold).not.toHaveBeenCalled();
  });
  it("记录持久化后、建暂存区前中断，重启不得补造收件或开批", () => {
    const site = rig();
    site.gate.admit(stage, () => {
      site.link.signal.throwIfAborted();
    });
    expect(readdirSync(site.root)).toEqual(["01.json"]);
    expect(readdirSync(site.store)).toEqual([]);
    expect(() => site.restart()).toThrow();
    expect(site.ledger.status()).toMatchObject({ rounds: 0, batches: 0, stopped: "manual" });
  });
  it.each(["lost", "truncated", "extra", "generation", "workbench", "orphan"] as const)(
    "重启前 %s，拒绝用不完整现场恢复",
    async (fault) => {
      const site = rig();
      await site.upload();
      const file = join(site.root, "01.json");
      const original = readFileSync(file);
      const fs = await import("node:fs");
      if (fault === "lost") fs.unlinkSync(file);
      if (fault === "extra") writeFileSync(join(site.root, "03.json"), original, { mode: 0o400 });
      if (fault === "orphan") mkdirSync(join(site.store, ".incoming"), { mode: 0o700 });
      if (fault === "truncated" || fault === "generation") {
        fs.unlinkSync(file);
        writeFileSync(
          file,
          fault === "truncated"
            ? original.subarray(0, 35)
            : original.toString().replace('"generation":1', '"generation":2'),
          { mode: 0o400 }
        );
      }
      if (fault === "workbench") {
        const path = join(site.target, "workbench");
        fs.unlinkSync(path);
        writeFileSync(path, Buffer.alloc(payload.length), { mode: 0o400 });
      }
      expect(() => site.restart()).toThrow();
      expect(site.hold).toHaveBeenCalledOnce();
      expect(site.ledger.status().rounds).toBe(0);
      expect(site.prepare).not.toHaveBeenCalled();
    }
  );
  it.each(["other-request", "other-run", "other-candidate"] as const)(
    "收件重启后有效签名 %s 不能改同号或同轮",
    async (fault) => {
      const site = rig();
      await site.upload();
      const reboot = site.restart();
      const run = fault === "other-run" ? id(91) : slot.slot;
      const second =
        fault === "other-candidate"
          ? signLabRecord(
              "cross",
              {
                ...binding,
                source,
                tools: hash(37),
                package: slot.packages.linux,
                workbench: digest(payload)
              },
              roles.cross.privateKey
            )
          : cross;
      const proposal = signLabRecord(
        "controller",
        {
          ...requestFields,
          slot: { ...slot, slot: run },
          run,
          crossProof: proofHash(second),
          batch: fault === "other-request" ? id(53) : requestFields.batch
        },
        roles.controller.privateKey
      );
      const changed = command("stage", proposal, run, second);
      const op = verifyLabOperation(local, changed);
      expect(op.requestHash).not.toBe(staged.requestHash);
      const frame = encodeWire({
        op: "supply",
        bytes: payload.length,
        raw: JSON.parse(changed.toString()) as unknown
      });
      await expect(writeAtSite(reboot, frame, site.link.signal, payload)).rejects.toThrow();
      expect(site.hold).toHaveBeenCalledOnce();
      expect(site.ledger.status()).toMatchObject({ stopped: "manual", batches: 0, rounds: 0 });
      expect(readdirSync(site.store)).toEqual([candidate]);
      expect(readdirSync(site.root)).toEqual(["01.json"]);
    }
  );
  it.each(["open", "reserve"] as const)("%s 不得在收件记录缺失时反向补造", async (action) => {
    const site = rig();
    await site.upload();
    if (action === "reserve") await writeAtSite(site.routes, intent("open"), site.link.signal);
    const fs = await import("node:fs");
    fs.unlinkSync(join(site.root, "01.json"));
    await expect(writeAtSite(site.routes, intent(action), site.link.signal)).rejects.toThrow();
    expect(site.hold).toHaveBeenCalledOnce();
    expect(readdirSync(site.root)).toEqual([]);
    expect(site.ledger.status()).toMatchObject({ batches: Number(action === "reserve"), rounds: 0 });
  });
  it("原件已封存但打开前已停，不能改写收件记录", async () => {
    const site = rig();
    site.ledger.stop();
    await expect(site.upload()).rejects.toThrow();
    expect(readdirSync(site.root)).toEqual([]);
    expect(readdirSync(site.store)).toEqual([]);
  });
});
function nextAttempt(
  buildId: number,
  tools = 11,
  batch = 123,
  step: 1 | 2 = 1,
  build: "windows" | "linux" = "windows"
) {
  const run = id(buildId);
  const second = signLabRecord(
    "cross",
    { ...binding, source, tools: hash(tools), package: slot.packages.linux, workbench: digest(payload) },
    roles.cross.privateKey
  );
  const next = signLabRecord(
    "controller",
    {
      ...requestFields,
      slot: { ...slot, slot: run },
      run,
      batch: id(batch),
      round: step,
      build,
      crossProof: proofHash(second)
    },
    roles.controller.privateKey
  );
  const nextRaw = command("stage", next, run, second);
  const op = verifyLabOperation(local, nextRaw);
  const frame = encodeWire({
    op: "supply",
    bytes: payload.length,
    raw: JSON.parse(nextRaw.toString()) as unknown
  });
  return { frame, op, run, raw: nextRaw };
}
function priorRound(site: Rig, rawBytes: Buffer) {
  const op = verifyLabOperation(local, rawBytes);
  const key = reservationFor(op);
  if (!site.ledger.status().activeBatch) site.ledger.openBatch(key);
  const row = site.ledger.reserve(key);
  site.journal.select(row.sequence, {
    run: key.run,
    request: key.request,
    candidate: key.candidate,
    stage: op.commandHash,
    baseline: hash(33),
    staged: true,
    start: hash(34),
    job: hash(35),
    running: true,
    retire: hash(38),
    devices: [hash(502), hash(503)],
    archive: hash(33),
    collect: rawBytes.equals(stage) ? verifyLabOperation(local, collect).commandHash : hash(37),
    cleared: true,
    rollback: false
  });
  site.ledger.finish(key, "passed");
  if ((row.sequence - 1) % 4 === 0) site.ledger.closeBatch({ batch: key.batch, candidate: key.candidate });
}
describe.runIf(linux)("换轮复用与封存容量", () => {
  it("下一轮复用旧候选遇到截断，不得留下可开批的新记录", async () => {
    const site = rig();
    await site.upload();
    priorRound(site, stage);
    const next = nextAttempt(21);
    expect(candidateId(next.op.claim)).toBe(candidate);
    await expect(site.upload(payload.subarray(1), next.frame)).rejects.toThrow();
    expect(readdirSync(site.root)).toEqual(["01.json"]);
    expect(site.ledger.status()).toMatchObject({ rounds: 1, batches: 1 });
    expect(await site.upload(payload, next.frame)).toEqual({ candidate, fresh: false });
    expect(readdirSync(site.root)).toEqual(["01.json", "02.json"]);
    expect(readFileSync(join(site.target, "workbench")).equals(payload)).toBe(true);
  });
  it("同代第三份候选可完整发布与查回，第四份不写记录也不替换前三份", async () => {
    const site = rig();
    await site.upload();
    priorRound(site, stage);
    for (const batch of [2, 3]) {
      for (const offset of [0, 1, 2, 3]) {
        const next = nextAttempt(
          batch * 10 + offset,
          batch + 20,
          batch + 50,
          offset % 2 ? 2 : 1,
          offset < 2 ? "windows" : "linux"
        );
        const expected = candidateId(next.op.claim);
        const give = () => site.upload(payload, next.frame);
        expect(await give()).toEqual({ candidate: expected, fresh: offset === 0 });
        if (offset === 0) expect(await give()).toEqual({ candidate: expected, fresh: false });
        priorRound(site, next.raw);
      }
    }
    const before = readdirSync(site.store);
    expect(before).toHaveLength(3);
    const extra = nextAttempt(45, 44, 67);
    await expect(site.upload(payload, extra.frame)).rejects.toThrow();
    expect(readdirSync(site.store)).toEqual(before);
    expect(readdirSync(site.root)).toHaveLength(9);
    expect(site.ledger.status()).toMatchObject({ rounds: 9, batches: 3 });
  });
});
describe.runIf(linux)("已收原件复核", () => {
  it.each(["duplicate", "open", "reserve"] as const)(
    "原件同长替换发生在 %s 前，拒绝并保留停用现场",
    async (action) => {
      const site = rig();
      await site.upload();
      if (action === "reserve") await writeAtSite(site.routes, intent("open"), site.link.signal);
      const fs = await import("node:fs");
      const file = join(site.target, "workbench");
      fs.unlinkSync(file);
      writeFileSync(file, Buffer.alloc(payload.length), { mode: 0o400 });
      if (action === "duplicate") await expect(site.upload()).rejects.toThrow();
      else await expect(writeAtSite(site.routes, intent(action), site.link.signal)).rejects.toThrow();
      expect(site.ledger.status().rounds).toBe(0);
      expect(site.hold).toHaveBeenCalledOnce();
      expect(site.ledger.status().stopped).toBe("manual");
      expect(readdirSync(site.root)).toEqual(["01.json"]);
      expect(existsSync(file)).toBe(true);
    }
  );
  it("收件中途只读查询与停止不会越过未完成的交付", async () => {
    const site = rig();
    const body = new PassThrough();
    const job = site.admission(body);
    const denied = expect(job).rejects.toThrow();
    await vi.waitFor(() => {
      expect(existsSync(join(site.store, ".incoming"))).toBe(true);
    });
    await site.routes.legacy(command("stop"), site.link.signal);
    expect(site.ledger.status()).toMatchObject({ batches: 0, rounds: 0, stopped: "manual" });
    body.write(payload);
    await denied;
    expect(readdirSync(site.root)).toEqual(["01.json"]);
    expect(readdirSync(site.store)).toEqual([".incoming"]);
    expect(site.prepare).not.toHaveBeenCalled();
  });
});
it.runIf(linux)("复用同一制品时收件记录单独丢失，不把再次传送当成首次收件", async () => {
  const site = rig();
  await site.upload();
  priorRound(site, stage);
  const next = nextAttempt(88);
  const give = () => site.upload(payload, next.frame);
  await give();
  const fs = await import("node:fs");
  const record = join(site.root, "02.json");
  fs.unlinkSync(record);
  await expect(give()).rejects.toThrow();
  expect(site.hold).toHaveBeenCalledOnce();
  expect(existsSync(record)).toBe(false);
  expect(site.ledger.status()).toMatchObject({ rounds: 1, batches: 1 });
});
describe.runIf(linux)("当轮动作结算", () => {
  it("已准备时控制端断联，保留已扣轮次，不能启动或再次准备", async () => {
    const site = rig();
    await site.upload();
    await site.reserve();
    const { dispatch } = await channel(site);
    expect((await dispatch("stage")).result).toBe("done");
    await expect(dispatch("start", "after-preparation")).rejects.toThrow();
    await vi.waitFor(() => {
      expect(site.ledger.status().stopped).toBe("manual");
    });
    expect(site.prepare).toHaveBeenCalledOnce();
    expect(site.launch).not.toHaveBeenCalled();
    expect(site.ledger.status()).toMatchObject({ rounds: 1, pendingRun: slot.slot });
    await expect(dispatch("start")).rejects.toThrow();
    expect(site.prepare).toHaveBeenCalledOnce();
  });
  it("最后回执丢失时以双方原报告查回，任一端失败都不能借用历史成功或重清", async () => {
    const site = rig();
    await site.upload();
    priorRound(site, stage);
    const { exchange } = await channel(site);
    const before = site.ledger.status();
    const evidence = collected();
    const frame = (e: unknown) => encodeWire({ op: "finish", raw: raw("collect"), evidence: e });
    for (const role of ["writer", "desktop"] as const) {
      const proof = evidence[role];
      const failed = { ...evidence, [role]: { ...proof, report: { ...proof.report, remaining: 1 } } };
      await expect(exchange(frame(failed))).rejects.toThrow();
      const missing = role === "writer" ? { desktop: evidence.desktop } : { writer: evidence.writer };
      await expect(exchange(frame(missing))).rejects.toThrow();
    }
    await expect(exchange(frame(collected(true)))).rejects.toThrow();
    const reply = await exchange(frame(evidence));
    const verified = wireReply("finish", reply);
    expect(verified).toMatchObject({
      run: slot.slot,
      batch: staged.claim.batch,
      candidate,
      clean: true,
      retired: 2,
      charged: 0,
      unresolved: 0
    });
    expect(await exchange(frame(evidence))).toEqual(reply);
    expect(site.ledger.status()).toEqual(before);
    expect(site.journal.inventory().count).toBe(1);
    expect(site.prepare).not.toHaveBeenCalled();
    expect(site.launch).not.toHaveBeenCalled();
  });
});
describe.runIf(linux)("控制端读取写作机账本", () => {
  it("冷启动仅凭本轮签名 check 和新挑战读取状态，不需要原件且不能代替容量和预扣", async () => {
    const site = rig();
    const before = site.ledger.status();
    const { exchange } = await channel(site);
    await expect(exchange(command("check"))).rejects.toThrow();
    const request = { op: "check", raw: raw("check"), nonce: hash(41) };
    const reply = wireReply("check", await exchange(encodeWire(request)));
    guard("status" in reply);
    expect(
      verifyLabReceipt(local, "writer", reply.proof, verifyLabOperation(local, command("check"))).result
    ).toBe("done");
    expect(verifyLedgerSnapshot(local, command("check"), request.nonce, reply)).toEqual(before);
    await expect(exchange(encodeWire({ ...request, raw: raw("stage") }))).rejects.toThrow();
    expect(site.ledger.lookup(slot.slot)).toBeUndefined();
    expect(site.ledger.status()).toEqual(before);
    expect(readdirSync(site.store)).toEqual([]);
    expect(readdirSync(site.root)).toEqual([]);
    expect(site.prepare).not.toHaveBeenCalled();
    expect(site.launch).not.toHaveBeenCalled();
  });
});
// 仅替换 SSH 的两条字节流，使用实际转送、Unix socket、写作机和控制端编解码与持久队列。
function controllerLink(
  site: Rig,
  source = (): Readable => Readable.from([payload.subarray(0, 11), payload.subarray(11)]),
  onRecheck?: () => void
): WriterLink {
  return {
    bytes: payload.length,
    async exchange(frame, signal, answer) {
      const output = new PassThrough();
      const input = new PassThrough();
      const active = AbortSignal.any([site.link.signal, signal, AbortSignal.timeout(10000)]);
      const relay = relayEntry(output, input, active, () => {
        active.throwIfAborted();
        onRecheck?.();
      }).then(() => {
        input.end();
      });
      const request = exchangeWriterBytes({ input, output, payload: source }, frame, active, answer);
      try {
        const [result] = await Promise.all([request, relay]);
        return result;
      } finally {
        output.destroy();
        input.destroy();
        await Promise.allSettled([request, relay]);
      }
    }
  };
}

describe.runIf(linux)("受管入口逐次核对写入", () => {
  it.each(["receive", "publish"] as const)("转送端复核停顿三十秒不转发过期的 %s 挑战", async (target) => {
    const site = rig();
    await channel(site);
    const issue = site.writer.beforeWrite.bind(site.writer);
    let armed = false;
    vi.spyOn(site.writer, "beforeWrite").mockImplementation((raw, phase, confirm, signal) =>
      issue(
        raw,
        phase,
        (nonce, proof, limit) => {
          armed = phase === target;
          return confirm(nonce, proof, limit);
        },
        signal
      )
    );
    const now = performance.now.bind(performance);
    let elapsed = 0;
    const clock = vi.spyOn(performance, "now").mockImplementation(() => now() + elapsed);
    const link = controllerLink(site, undefined, () => {
      if (!armed) return;
      armed = false;
      elapsed += 30000;
    });
    const client = controllerWriter(link, () => local, site.link.signal);
    const respond = permit(stage);
    const observed: string[] = [];
    try {
      await expect(
        client.supply(stage, (phase, nonce, proof) => {
          observed.push(phase);
          return respond(phase, nonce, proof);
        })
      ).rejects.toThrow();
    } finally {
      clock.mockRestore();
    }
    expect(elapsed).toBe(30000);
    expect(observed).toEqual(target === "receive" ? [] : ["receive"]);
    if (target === "publish")
      await vi.waitFor(() => {
        expect(site.hold).toHaveBeenCalledOnce();
      });
    expect(site.ledger.status()).toMatchObject({
      rounds: 0,
      batches: 0,
      stopped: target === "publish" ? "manual" : null
    });
    expect(readdirSync(site.store)).toEqual(target === "receive" ? [] : [".incoming"]);
  });
  it.each(["open", "reserve"] as const)("已收件仍拒绝旧单清单 %s，当前许可可继续", async (op) => {
    const site = rig();
    const { write, exchange } = await channel(site);
    await write("supply");
    if (op === "reserve") await write("open");
    const before = site.ledger.status();
    await expect(exchange(command(op))).rejects.toThrow();
    expect(site.ledger.status()).toEqual(before);
    expect(await write(op)).toHaveProperty("fresh", true);
    expect(site.ledger.status()).toMatchObject({ batches: 1, rounds: Number(op === "reserve") });
  });

  it.each(["receive", "publish", "open", "reserve"] as const)(
    "控制队列在 %s 挑战发出后停用，不靠另送停机阻止落盘",
    async (target) => {
      const site = rig();
      const { write } = await channel(site);
      const control = realpathSync.native(mkdtempSync(join(tmpdir(), "tx-")));
      onTestFinished(() => {
        rmSync(control, { force: true, recursive: true });
      });
      const clock = { clock: slot.slot, elapsedMs: 1, healthy: true, humanActions: 0 };
      const queue = () =>
        new SoakQueue(
          control,
          () => local,
          () => clock
        );
      const opened = vi.fn(() => Readable.from([payload]));
      const client = controllerWriter(controllerLink(site, opened), () => local, site.link.signal);
      const before = await client.status(command("check"));
      initializeSoakQueue(control, local, before, clock);
      const owner = { queue: queue(), expected: before };
      expect(owner.queue.prepare(command("reserve"), before)).toBe(true);
      const intake = target === "receive" || target === "publish";
      if (!intake) await write("supply", owner);
      if (target === "reserve") {
        await write("open", owner);
        owner.expected = await client.status(command("check"));
      }
      const input = intake ? stage : command(target);
      const sign = permit(input, owner);
      const observed: string[] = [];
      const respond: WritePermit = (phase, nonce, proof) => {
        observed.push(phase);
        if (phase === target) queue().stop();
        return sign(phase, nonce, proof);
      };
      await expect(intake ? client.supply(input, respond) : client.reserve(input, respond)).rejects.toThrow();
      expect(observed).toEqual(target === "publish" ? ["receive", "publish"] : [target]);
      expect(opened).toHaveBeenCalledTimes(Number(target === "publish"));
      expect(queue().inspect().status).toBe("stopped");
      if (target === "publish")
        await vi.waitFor(() => {
          expect(site.hold).toHaveBeenCalledOnce();
        });
      expect(site.ledger.status()).toMatchObject({
        batches: Number(target === "reserve"),
        rounds: 0,
        stopped: target === "publish" ? "manual" : null
      });
      expect(readdirSync(site.root)).toEqual(target === "receive" ? [] : ["01.json"]);
      expect(readdirSync(site.store)).toEqual(
        intake ? (target === "receive" ? [] : [".incoming"]) : [candidate]
      );
      expect(site.prepare).not.toHaveBeenCalled();
      expect(site.launch).not.toHaveBeenCalled();
    }
  );

  it("收件中另连停机，只签发原号当次决定，不发布残卷", async () => {
    const site = rig();
    const { exchange } = await channel(site);
    const before = site.ledger.status();
    const stream = new PassThrough();
    const actor = controllerWriter(
      controllerLink(site, () => stream),
      () => local,
      site.link.signal
    );
    const upload = expect(actor.supply(stage, permit(stage))).rejects.toThrow();
    try {
      await vi.waitFor(() => {
        expect(existsSync(join(site.store, ".incoming"))).toBe(true);
      });
      const wrong = signLabRecord(
        "controller",
        { ...requestFields, batch: id(53) },
        roles.controller.privateKey
      );
      await expect(exchange(intent("stop", command("stop", wrong)))).rejects.toThrow();
      expect(site.ledger.status()).toEqual(before);
      await actor.stop(command("stop"), {
        before,
        openPermitted: false,
        opened: false,
        reservePermitted: false,
        reserved: false
      });
      // 本地文件正常读尽，传送连接仍须双向打开。拒绝来自停机，不靠截断数据。
      stream.end(payload);
      await upload;
      expect(site.ledger.status()).toMatchObject({ stopped: "manual", rounds: 0, batches: 0 });
      expect(readdirSync(site.store)).toEqual([".incoming"]);
      expect(site.contain).toHaveBeenCalledOnce();
    } finally {
      stream.destroy();
      await upload;
    }
  });

  it.each(["unopened", "opened", "reused", "charged"] as const)(
    "%s 停机回执只证本次、原检查点与实际扣次",
    async (ownership) => {
      const site = rig();
      const { write, exchange } = await channel(site);
      let stop = command("stop");
      if (ownership === "reused") {
        await write("supply");
        priorRound(site, stage);
        const prior = nextAttempt(21);
        await site.upload(payload, prior.frame);
        priorRound(site, prior.raw);
        const active = nextAttempt(22, 11, 123, 2);
        await site.upload(payload, active.frame);
        const evidence = JSON.parse(active.raw.toString()) as {
          controller: typeof controller;
          cross: typeof cross;
        };
        stop = command("stop", evidence.controller, active.run, evidence.cross);
      }
      const before = site.ledger.status();
      const opened = ownership === "opened" || ownership === "charged";
      const charged = ownership === "charged";
      const progress: StopProgress = {
        before,
        openPermitted: opened,
        opened,
        reservePermitted: charged,
        reserved: charged
      };
      if (opened) {
        await write("supply");
        await write("open");
      }
      if (charged) await write("reserve");
      const expected = site.ledger.status();
      const op = verifyLabOperation(local, stop);
      const nonce = randomBytes(32).toString("hex");
      const response = wireReply(
        "stop",
        await exchange(encodeWire({ op: "stop", raw: JSON.parse(stop.toString()) as unknown, nonce }))
      );
      guard("ownership" in response);
      verifyStopped(local, op, nonce, response, progress);
      expect(response.ownership).toBe(ownership);
      expect(response.status).toEqual(site.ledger.status());
      expect(response.status).toMatchObject({
        batches: expected.batches,
        rounds: expected.rounds,
        pendingRun: expected.pendingRun,
        activeBatch: null,
        stopped: "manual"
      });
      expect(() => {
        verifyStopped(local, op, hash(50), response, progress);
      }).toThrow();
      expect(() => {
        verifyStopped(local, op, nonce, response, {
          ...progress,
          before: { ...before, checkpoint: hash(51) }
        });
      }).toThrow();
      expect(() => {
        verifyStopped(local, op, nonce, { ...response, ownership: charged ? "opened" : "charged" }, progress);
      }).toThrow();
      expect(() => {
        verifyStopped(
          local,
          op,
          nonce,
          { ...response, status: { ...response.status, rounds: expected.rounds + 1 } },
          progress
        );
      }).toThrow();
      expect(site.contain).toHaveBeenCalledOnce();
      expect(site.journal.inventory().count).toBe(before.rounds);
      expect(site.launch).not.toHaveBeenCalled();
    }
  );
});

async function stagedController() {
  const site = rig();
  const { errors } = await channel(site);
  const control = realpathSync.native(mkdtempSync(join(tmpdir(), "wire-ctl-")));
  onTestFinished(() => {
    rmSync(control, { recursive: true, force: true });
  });
  const policy = () => local;
  const signal = site.link.signal;
  const monitor = { clock: slot.slot, elapsedMs: 1, healthy: true, humanActions: 0 };
  const reopen = () => new SoakQueue(control, policy, () => monitor);
  const link = controllerLink(site);
  const client = controllerWriter(link, policy, signal);
  const check = command("check"),
    reserve = command("reserve");
  initializeSoakQueue(control, local, await client.status(check), monitor);
  const queue = reopen();
  const expected = await client.status(check);
  expect(queue.prepare(reserve, expected)).toBe(true);
  await client.supply(stage, permit(stage, { queue, expected }));
  await client.preflight(check);
  const open = command("open");
  await client.reserve(open, permit(open, { queue, expected }));
  const debit = await client.reserve(
    reserve,
    permit(reserve, { queue, expected: await client.status(check) })
  );
  const receipts = queue.receipts(local, reserve, collect);
  const checkpoint = receipts.reserve(debit.signed);
  expect(queue.dispatch(reserve, debit.signed, await client.status(check))).toBe(true);
  const key = roles.controller.privateKey;
  await client.interactive(stage, queue, key);
  return { site, errors, policy, signal, monitor, reopen, link, client, queue, receipts, checkpoint, key };
}

describe.runIf(linux)("受管启动时限", () => {
  it.each([
    ["首问 12 秒和建库 19 秒", 12000, 19000, 0, true],
    ["单问 119 秒", 119000, 0, 0, true],
    ["单问 121 秒", 121000, 0, 0, false],
    ["已用 270 秒再等 29 秒", 0, 270000, 29000, true],
    ["已用 270 秒再等 30 秒", 0, 270000, 30000, false]
  ] as const)(
    "%s，实际转送和账本按原请求判定",
    { timeout: 15000 },
    async (_, first, preparing, last, allowed) => {
      const { site, queue, client, key } = await stagedController();
      const received = vi.spyOn(site.writer, "start");
      let elapsed = 0;
      site.launch.mockImplementationOnce(async (_input, fence) => {
        await fence.confirmRegistration();
        fence.check();
      });
      const original = site.prepare.getMockImplementation();
      guard(original);
      site.prepare.mockImplementationOnce(async () => {
        const result = await original();
        elapsed += preparing;
        return result;
      });
      const clock = vi.spyOn(performance, "now").mockImplementation(() => elapsed);
      const sign = queue.confirm.bind(queue);
      const nonces = new Set<string>();
      vi.spyOn(queue, "confirm").mockImplementation((...args) => {
        const response = sign(...args);
        guard(!nonces.has(args[1]));
        nonces.add(args[1]);
        if (nonces.size === 1) elapsed += first;
        if (nonces.size === 3) elapsed += last;
        return response;
      });
      try {
        const outcome = client.interactive(start, queue, key, { stage, desktop: desktop("stage") });
        if (allowed) {
          const proof = await outcome;
          expect(verifyLabReceipt(local, "writer", proof, verifyLabOperation(local, start)).result).toBe(
            "accepted"
          );
        } else {
          await expect(outcome).rejects.toThrow();
          // 发端可能先到期。等原服务退出本次启动，再核查真实账本和收尾。
          const pending: unknown = received.mock.results[0]?.value;
          await expect(pending).rejects.toThrow();
        }
      } finally {
        clock.mockRestore();
      }
      expect(elapsed).toBe(first + preparing + last);
      expect(nonces.size).toBe(first === 121000 ? 1 : allowed ? 4 : 3);
      expect(site.prepare).toHaveBeenCalledTimes(first === 121000 ? 0 : 1);
      expect(site.launch).toHaveBeenCalledTimes(allowed ? 1 : 0);
      expect(site.journal.selected()?.running).toBe(allowed);
      expect(site.ledger.status()).toMatchObject({ batches: 1, rounds: 1, pendingRun: slot.slot });
      expect(site.ledger.lookup(slot.slot)?.outcome).toBeNull();
      if (!allowed && preparing) {
        expect(site.contain).toHaveBeenCalledOnce();
        expect(site.ledger.status().stopped).toBe("manual");
      }
    }
  );
});

it.runIf(linux)(
  "控制端经逐帧转送与本机套接字结算，末次回执丢失后只读原号和新状态",
  { timeout: 30000 },
  async () => {
    const { site, errors, policy, signal, monitor, reopen, link, client, queue, receipts, checkpoint, key } =
      await stagedController();
    await client.interactive(start, queue, key, { stage, desktop: desktop("stage") });
    // 双机业务、退役与清理仍用受控夹具。结算真正落盘后仅丢掉最后一条响应。
    const proof = site.retired();
    const evidence = { writer: await client.collect(collect), desktop: proof };
    receipts.save(evidence, checkpoint);
    const lost = controllerWriter(
      {
        bytes: link.bytes,
        async exchange(...args) {
          await link.exchange(...args);
          throw Error("finish reply lost");
        }
      },
      policy,
      signal
    );
    await expect(lost.finish(collect, receipts.read(checkpoint))).rejects.toThrow("finish reply lost");
    expect(reopen().inspect().status).toBe("pending");
    expect(site.ledger.status()).toMatchObject({ rounds: 1, batches: 1, pendingRun: null });
    monitor.elapsedMs++;
    const retry = controllerLink(site);
    const calls = vi.spyOn(retry, "exchange");
    expect(await confirmRound({ policy, signal, command, writer: retry, queue: reopen() })).toBe(true);
    expect(calls).toHaveBeenCalledTimes(2);
    expect(calls.mock.calls[0]?.[0]).toEqual(command("query"));
    expect(reopen().inspect().completed).toBe(1);
    expect(site.prepare).toHaveBeenCalledOnce();
    expect(site.launch).toHaveBeenCalledOnce();
    expect(errors).toEqual([]);
  }
);

it.runIf(linux)("两端独立目录仅经固定入口完成首轮准备与结算，查回和双端回执均不能替代新状态", async () => {
  const site = rig();
  const { exchange, write, dispatch } = await channel(site);
  const control = realpathSync.native(mkdtempSync(join(tmpdir(), "ctl-")));
  onTestFinished(() => {
    rmSync(control, { recursive: true, force: true });
  });
  const monitor = { clock: slot.slot, elapsedMs: 1, healthy: true, humanActions: 0 };
  const reserve = command("reserve");
  const snapshot = async () => {
    const nonce = randomBytes(32).toString("hex");
    const answer = wireReply("check", await exchange(encodeWire({ op: "check", raw: raw("check"), nonce })));
    guard("status" in answer);
    return verifyLedgerSnapshot(local, command("check"), nonce, answer);
  };
  const first = await snapshot();
  initializeSoakQueue(control, local, first, monitor);
  const reopen = () =>
    new SoakQueue(
      control,
      () => local,
      () => monitor
    );
  const queue = reopen();
  expect(queue.prepare(reserve, await snapshot())).toBe(true);
  expect(reopen().prepare(reserve, await snapshot())).toBe(false);
  expect(await write("supply", { queue, expected: first })).toEqual({ candidate, fresh: true });
  expect(await snapshot()).toEqual(first);
  expect(entryOutput(await exchange(command("check")))).toHaveProperty("warnings");
  await write("open", { queue, expected: first });
  const debit = await write("reserve", { queue, expected: await snapshot() });
  guard("proof" in debit && "fresh" in debit && debit.fresh);
  const pending = await snapshot();
  expect(queue.dispatch(reserve, debit.proof, pending)).toBe(true);
  const confirmWithQueue =
    (bytes: Uint8Array): ConfirmDispatch =>
    (nonce, writer) =>
      Promise.resolve(queue.confirm(bytes, nonce, writer, roles.controller.privateKey));
  expect((await dispatch("stage", undefined, confirmWithQueue)).result).toBe("done");
  expect((await dispatch("start", undefined, confirmWithQueue)).result).toBe("accepted");
  const client = site.retired();
  const writer = entryOutput(await exchange(collect));
  guard("receipt" in writer);
  const both = { writer, desktop: client };
  // 模拟最后一次确认的返回值丢失。新控制对象只能按原号读取回执和新状态。
  await exchange(encodeWire({ op: "finish", raw: raw("collect"), evidence: both }));
  const query = command("query");
  const found = entryOutput(await exchange(query));
  guard("proof" in found && !found.fresh);
  const result = { ...both, query, outcome: found.proof };
  monitor.elapsedMs++;
  const next = reopen();
  expect(next.inspect().status).toBe("pending");
  const final = await snapshot();
  expect(final).toMatchObject({ rounds: 1, batches: 1, pendingRun: null, activeBatch: null });
  expect(() => next.complete(collect, result, pending)).toThrow();
  expect(() => next.complete(collect, { ...result, outcome: debit.proof }, final)).toThrow();
  expect(() => next.complete(collect, { ...result, desktop: collected(true).desktop }, final)).toThrow();
  expect(next.inspect().records).toHaveLength(0);
  expect(next.complete(collect, result, final)).toBe(true);
  expect(next.complete(collect, result, final)).toBe(false);
  expect(reopen().inspect().records).toHaveLength(1);
  expect(await snapshot()).toEqual(final);
  expect(site.prepare).toHaveBeenCalledOnce();
  expect(site.launch).toHaveBeenCalledOnce();
});
function statusRig() {
  const base = realpathSync.native(mkdtempSync(join(tmpdir(), "ledger-")));
  onTestFinished(() => {
    rmSync(base, { recursive: true, force: true });
  });
  initializeLabLedger(base, local.generation);
  const clock = { bootId: randomUUID(), uptimeMs: 50 };
  const ledger = new LabLedger(base, local.generation, () => clock);
  const read = ledgerSnapshotReader(() => fixtureIdentity(), ledger, roles.writer.privateKey);
  const bytes = command("check");
  const nonce = hash(451);
  const claim = reservationFor(staged);
  const get = (challenge = nonce) => verifyLedgerSnapshot(local, bytes, challenge, read(bytes, challenge));
  return { ledger, clock, claim, read, bytes, nonce, get };
}

describe("写作机只读状态签名", () => {
  it("账本未预扣时只证明状态，原命令、实例、代次或本次挑战不符均拒绝", () => {
    const { ledger, read, bytes, nonce } = statusRig();
    const expected = ledger.status();
    const reply = read(bytes, nonce);
    const op = verifyLabOperation(local, bytes);
    const proof = verifyLabReceipt(local, "writer", reply.proof, op);
    expect(proof).toMatchObject({
      action: "check",
      result: "done",
      request: op.requestHash,
      command: op.commandHash,
      run: slot.slot,
      evidence: digest(JSON.stringify(["writer-status-v1", nonce, expected]))
    });
    expect(verifyLedgerSnapshot(local, bytes, nonce, reply)).toEqual(expected);
    const run = id(888);
    const other = signLabRecord(
      "controller",
      { ...requestFields, run, slot: { ...slot, slot: run } },
      roles.controller.privateKey
    );
    const wrong = {
      ...controller,
      payload: JSON.stringify({ ...requestFields, slot: { ...slot, windowsB: slot.windows } })
    };
    const pairing = signLabRecord(
      "controller",
      { ...requestFields, scenario: "pairing" },
      roles.controller.privateKey
    );
    for (const input of [
      command("query"),
      stage,
      start,
      command("check", other, run),
      command("check", wrong),
      command("check", pairing)
    ])
      expect(() => verifyLedgerSnapshot(local, input, nonce, reply)).toThrow();
    for (const p of [
      { ...local, generation: 2 },
      { ...local, enabled: false },
      { ...local, revoked: [candidate] },
      { ...local, keys: { ...local.keys, writer: local.keys.desktop, desktop: local.keys.writer } }
    ])
      expect(() => verifyLedgerSnapshot(p, bytes, nonce, reply)).toThrow();
    expect(() => verifyLedgerSnapshot(local, bytes, hash(452), reply)).toThrow();
    expect(ledger.status()).toEqual(expected);
  });
  it("在途的 accepted 与状态的 done 不得互用，核对前后均不消耗新轮次", () => {
    const { ledger, claim, read, nonce, bytes } = statusRig();
    ledger.openBatch(claim);
    ledger.reserve(claim);
    const answer = read(bytes, nonce);
    const active = checkWriterAction(local, stage, nonce, ledger, roles.writer.privateKey);
    expect(answer.status).toEqual(active.status);
    expect(currentCheck(local, staged, nonce, active).status).toEqual(answer.status);
    expect(() => currentCheck(local, staged, nonce, answer)).toThrow();
    expect(() => verifyLedgerSnapshot(local, bytes, nonce, active)).toThrow();
    const op = verifyLabOperation(local, bytes);
    const evidence = verifyLabReceipt(local, "writer", answer.proof, op).evidence;
    for (const proof of [
      writerReceipt(local, op, roles.writer.privateKey, "accepted", evidence),
      writerReceipt(
        local,
        op,
        roles.writer.privateKey,
        "done",
        digest(JSON.stringify([nonce, answer.status]))
      ),
      writerReceipt(local, op, roles.writer.privateKey, "done", answer.status.checkpoint),
      writerReceipt(local, staged, roles.writer.privateKey, "done", evidence),
      desktop("check", evidence)
    ])
      expect(() => verifyLedgerSnapshot(local, bytes, nonce, { ...answer, proof })).toThrow();
    expect(ledger.status()).toEqual(answer.status);
  });
  it("签名覆盖完整状态，字段顺序不影响核验，篡改剩余窗口、停用或漏字段均拒绝", () => {
    const { ledger, claim, read, nonce, bytes } = statusRig();
    ledger.openBatch(claim);
    ledger.reserve(claim);
    const answer = read(bytes, nonce);
    const check = (value: unknown) => verifyLedgerSnapshot(local, bytes, nonce, value as WriterCheck);
    const entries = Object.entries(answer.status);
    expect(check({ ...answer, status: Object.fromEntries([...entries].reverse()) })).toEqual(answer.status);
    const changed: LedgerStatus = {
      generation: 2,
      batches: 2,
      rounds: 2,
      failures: 1,
      activeBatch: id(99),
      remainingMs: 1,
      pendingRun: id(99),
      stopped: "manual",
      exhausted: true,
      checkpoint: hash(99)
    };
    for (const key of Object.keys(changed) as (keyof LedgerStatus)[]) {
      expect(changed[key]).not.toEqual(answer.status[key]);
      expect(() => check({ ...answer, status: { ...answer.status, [key]: changed[key] } })).toThrow();
      expect(() =>
        check({ ...answer, status: Object.fromEntries(entries.filter(([k]) => k !== key)) })
      ).toThrow();
    }
    expect(() => check({ ...answer, version: 2 })).toThrow();
    expect(() => check({ ...answer, status: { ...answer.status, remaining: 0 } })).toThrow();
    const status = { ...answer.status, generation: 2 };
    const proof = writerReceipt(
      local,
      verifyLabOperation(local, bytes),
      roles.writer.privateKey,
      "done",
      digest(JSON.stringify(["writer-status-v1", nonce, status]))
    );
    expect(() => check({ status, proof })).toThrow();
  });
  it("未核准的动作和挑战不能读库，读取期间本机停用或身份变化不得签回执", () => {
    const { ledger, bytes, nonce } = statusRig();
    const status = vi.fn(() => ledger.status());
    const read = ledgerSnapshotReader(() => fixtureIdentity(), { status }, roles.writer.privateKey);
    for (const bad of ["", nonce.slice(1), "E".repeat(64), nonce + "\n"])
      expect(() => read(bytes, bad)).toThrow();
    for (const action of ["stage", "start", "open", "reserve", "query", "stop", "collect", "retire"] as const)
      expect(() => read(command(action), nonce)).toThrow();
    expect(() =>
      ledgerSnapshotReader(() => fixtureIdentity(), { status }, roles.desktop.privateKey)(bytes, nonce)
    ).toThrow();
    expect(status).not.toHaveBeenCalled();
    for (const changed of [{ stopped: true }, { instance: randomUUID() }, { manager: hash(55) }]) {
      let second = false;
      const inspect = () => ({ ...fixtureIdentity(), ...(second ? changed : {}) });
      const delayed = ledgerSnapshotReader(
        inspect,
        {
          status: () => {
            second = true;
            return ledger.status();
          }
        },
        roles.writer.privateKey
      );
      expect(() => delayed(bytes, nonce)).toThrow();
    }
  });
  it("八小时到期时状态核对沿用写作机时钟，不能刷新原窗口或恢复在途任务", () => {
    const { clock, ledger, claim, get } = statusRig();
    ledger.openBatch(claim);
    ledger.reserve(claim);
    const first = get();
    clock.uptimeMs += 8 * 3600000 - 1;
    expect(get(hash(452))).toEqual({ ...first, remainingMs: 1 });
    clock.uptimeMs++;
    const closed = get(hash(453));
    expect(closed).toMatchObject({
      stopped: "timeout",
      batches: 1,
      rounds: 1,
      pendingRun: slot.slot,
      activeBatch: null,
      remainingMs: 0
    });
    expect(get(hash(454))).toEqual(closed);
    expect(() => ledger.reserve({ ...claim, run: id(700) })).toThrow();
  });
  it("最后一批结算后仍可读回耗尽项，不能补开、预扣或重置用量", () => {
    const { ledger, claim, get } = statusRig();
    for (let i = 0; i < 12; i++) {
      const batch = id(i + 80);
      const row = { ...claim, batch, run: id(i + 120), request: hash(i + 120) };
      ledger.openBatch(row);
      ledger.reserve(row);
      ledger.finish(row, "passed");
      ledger.closeBatch({ batch, candidate });
    }
    const full = get();
    expect(full).toMatchObject({
      batches: 12,
      rounds: 12,
      exhausted: true,
      activeBatch: null,
      pendingRun: null,
      remainingMs: 0
    });
    expect(() => ledger.openBatch(claim)).toThrow();
    expect(() => ledger.reserve(claim)).toThrow();
    expect(get(hash(452))).toEqual(full);
  });
});
