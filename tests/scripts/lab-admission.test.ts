/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：验证专用来宾的固定目标、独立签发、跨阶段回执及 72 小时排程边界。
 */
import { generateKeyPairSync } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LabLedger, initializeLabLedger } from "../../scripts/cross-machine/lab-ledger.ts";
import {
  checkWriterAction,
  reservationFor,
  reserveSignedRun,
  verifyDesktopReservation
} from "../../scripts/cross-machine/lab-reservation.ts";
import { describe, it, expect, onTestFinished, vi } from "vitest";
import { batchManifest, desktopSlot, parseLabRecord } from "../../scripts/cross-machine/dedicated.ts";
import { pins } from "../../scripts/cross-machine/batch-policy.ts";
import {
  labPolicy,
  proofHash,
  signLabRecord,
  verifyLabOperation,
  verifyLabReceipt,
  type LabAction
} from "../../scripts/cross-machine/lab-admission.ts";
import { cleanupHash, soakProgress, soakStep } from "../../scripts/cross-machine/lab-soak.ts";
import { initializeSoakQueue, SoakQueue } from "../../scripts/cross-machine/lab-controller.ts";
import { runControllerSchedule } from "../../scripts/cross-machine/controller-schedule.ts";
import {
  initializeDesktopClaims,
  claimDesktopAction,
  takeDesktopAction
} from "../../scripts/cross-machine/lab-desktop.ts";
const sha = (n: number) => n.toString(16).padStart(64, "0");
const id = (n: number) => sha(n).slice(-24);
const pack = (v: unknown) => Buffer.from(JSON.stringify(v));
const slot = {
  slot: id(1),
  writer: "192.168.0.164",
  linux: { user: "nm-lab-writer", instance: "f08d2de2-0bfe-45ec-8f01-81e3c3a257f1" },
  windows: { user: "nm-lab-a", instance: "35d23f71-14f3-4621-a6ff-ec6451273084" },
  windowsB: { user: "nm-lab-b", instance: "35d23f71-14f3-4621-a6ff-ec6451273084" },
  hostKey: "a80cd622338b5ecedf8b1a137196f5132555015cbdbec8f8a44f013286d1fe51",
  version: "1.5.15",
  packages: { windows: sha(1), linux: sha(2) }
};
describe("专用来宾清单", () => {
  const m = { slot, runner: "runner25", release: "e036aa10f2", script: sha(7), check: sha(8) };
  const pin = { slot, client: "192.168.0.168", node: sha(3), gate: sha(4), worker: sha(5) };
  it("控制端、登记和桌面安装与清理使用相同的固定身份", () => {
    expect(parseLabRecord(pack(m), batchManifest)).toEqual(m);
    expect(parseLabRecord(pack(pin), pins)).toEqual(pin);
    for (const name of ["nm-lab-a", "nm-lab-b"])
      expect(desktopSlot(pack(slot), slot.slot, name).windows.user).toBe(name);
    expect(() => desktopSlot(pack(slot), id(7), "nm-lab-a")).toThrow();
    expect(() => desktopSlot(pack(slot), slot.slot, "nm-lab-other")).toThrow();
    expect(() => pins.parse({ ...pin, client: "192.168.0.163" })).toThrow();
  });
  it("拒绝错账号、同名异机、错目标及跨账号交换", () => {
    for (const changed of [
      { linux: { ...slot.linux, user: "nm-lab-other" } },
      { linux: { ...slot.linux, instance: "63aaf92b-a6fb-4114-ac55-4d567943fef0" } },
      { writer: "192.168.0.162" },
      { hostKey: sha(6) },
      { windows: slot.windowsB, windowsB: slot.windows },
      { windowsB: { ...slot.windowsB, instance: "63aaf92b-a6fb-4114-ac55-4d567943fef0" } }
    ]) {
      const bad = { ...slot, ...changed };
      expect(() => parseLabRecord(pack({ ...m, slot: bad }), batchManifest)).toThrow();
      expect(() => parseLabRecord(pack({ ...pin, slot: bad }), pins)).toThrow();
      expect(() => desktopSlot(pack(bad), slot.slot, "nm-lab-a")).toThrow();
    }
  });
  it("重复字段、非法编码及超限在解析前后均被拒绝", () => {
    for (const raw of [
      Buffer.from('{"r\\u0075nner":"runner1",' + JSON.stringify(m).slice(1)),
      Buffer.concat([Buffer.from([0xff]), pack(m)]),
      Buffer.alloc(65537, 32)
    ])
      expect(() => parseLabRecord(raw, batchManifest)).toThrow();
  });
});
const key = () => generateKeyPairSync("ed25519");
const identity = { controller: key(), native: key(), cross: key(), writer: key(), desktop: key() };
const keys = Object.fromEntries(
  Object.entries(identity).map(([k, v]) => [
    k,
    v.publicKey.export({ format: "der", type: "spki" }).toString("base64url")
  ])
);
const binding = { campaign: id(33), generation: 5 };
const managers = {
  writerManager: sha(50),
  desktopManager: sha(51),
  writerRunner: sha(52),
  desktopRunner: sha(53)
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
  adapter: sha(21),
  migrations: sha(22),
  lock: sha(23)
} as const;
const nativeRecord = { ...binding, source, tools: sha(60), package: slot.packages.windows };
const crossRecord = { ...binding, source, tools: sha(61), package: slot.packages.linux, workbench: sha(62) };
const native = signLabRecord("native", nativeRecord, identity.native.privateKey);
const cross = signLabRecord("cross", crossRecord, identity.cross.privateKey);
const request = {
  ...binding,
  ...managers,
  nativeProof: proofHash(native),
  crossProof: proofHash(cross),
  slot,
  run: slot.slot,
  batch: id(2),
  scenario: "workbench",
  build: "windows",
  round: 1
} as const;
function create(
  action: LabAction = "reserve",
  input: Parameters<typeof signLabRecord<"controller">>[1] = request
) {
  const controller = signLabRecord("controller", input, identity.controller.privateKey);
  const common = { ...binding, run: input.run, request: proofHash(controller), action };
  const command = signLabRecord("command", common, identity.controller.privateKey);
  const report = { ...common, command: proofHash(command), result: "accepted", evidence: sha(40) } as const;
  return { proof: { controller, native, cross, command }, report };
}
describe("长期准入", () => {
  it("双来源同提交才能执行，错场景、换包和不同阶段不得复用签名", () => {
    const { proof, report } = create();
    const op = verifyLabOperation(local, pack(proof));
    const reserve = signLabRecord("writer", report, identity.writer.privateKey);
    expect(verifyLabReceipt(local, "writer", reserve, op)).toEqual(report);
    expect(() => verifyLabReceipt(local, "desktop", reserve, op)).toThrow();
    const next = verifyLabOperation(local, pack(create("start").proof));
    expect(next.requestHash).toBe(op.requestHash);
    expect(next.commandHash).not.toBe(op.commandHash);
    expect(() => verifyLabReceipt(local, "writer", reserve, next)).toThrow();
    const other = create("reserve", { ...request, scenario: "pairing" }).proof;
    expect(() => verifyLabOperation(local, pack({ ...proof, controller: other.controller }))).toThrow();
    const wrong = signLabRecord(
      "cross",
      { ...crossRecord, source: { ...source, commit: "2".repeat(40) } },
      identity.cross.privateKey
    );
    const mixed = create("reserve", { ...request, crossProof: proofHash(wrong) }).proof;
    expect(() => verifyLabOperation(local, pack({ ...mixed, cross: wrong }))).toThrow();
    const changed = create("reserve", {
      ...request,
      slot: { ...slot, packages: { ...slot.packages, linux: sha(0) } }
    }).proof;
    expect(() => verifyLabOperation(local, pack(changed))).toThrow();
  });
  it("本机停止、代次变化、身份复用、成品撤销与未知字段一律拒绝", () => {
    const { proof } = create();
    for (const change of [
      { enabled: false },
      { generation: 6 },
      { campaign: id(55) },
      { writerRunner: sha(123) },
      { revoked: [sha(1)] },
      { revoked: [crossRecord.workbench] },
      { keys: { ...local.keys, native: local.keys.controller } },
      { windowsA: local.windowsB }
    ]) {
      expect(() => verifyLabOperation({ ...local, ...change }, pack(proof))).toThrow();
    }
    expect(verifyLabOperation({ ...local, enabled: false }, pack(create("stop").proof)).action).toBe("stop");
    const forged = signLabRecord("native", nativeRecord, identity.cross.privateKey);
    const reissued = create("reserve", { ...request, nativeProof: proofHash(forged) }).proof;
    expect(() => verifyLabOperation(local, pack({ ...reissued, native: forged }))).toThrow();
    expect(() => verifyLabOperation(local, pack({ ...proof, extra: "ignore" }))).toThrow();
    expect(() =>
      verifyLabOperation(
        local,
        pack({ ...proof, native: { ...proof.native, payload: proof.native.payload + " " } })
      )
    ).toThrow();
  });
});
function isolated() {
  const dir = mkdtempSync(join(tmpdir(), "nm-uat-"));
  onTestFinished(() => {
    rmSync(dir, { recursive: true, force: true });
  });
  initializeLabLedger(dir, binding.generation);
  const clock = { bootId: "fd0739ad-6086-41bb-bd7a-835c4bd43ed0", uptimeMs: 0 };
  const ledger = new LabLedger(dir, binding.generation, () => clock);
  const send = (action: LabAction, input: Parameters<typeof create>[1] = request) =>
    reserveSignedRun(local, pack(create(action, input).proof), ledger, identity.writer.privateKey);
  return { dir, ledger, clock, send };
}
it("组合候选撤销后不能开批和预扣，即使两个包未单独撤销", () => {
  const { ledger } = isolated();
  const raw = pack(create().proof);
  const candidate = reservationFor(verifyLabOperation(local, raw)).candidate;
  const policy = { ...local, revoked: [candidate] };
  for (const action of ["open", "reserve", "start"] as const) {
    const input = pack(create(action).proof);
    expect(() => verifyLabOperation(policy, input)).toThrow();
    expect(() => reserveSignedRun(policy, input, ledger, identity.writer.privateKey)).toThrow();
  }
  expect(ledger.status()).toMatchObject({ batches: 0, rounds: 0 });
});
it("首个运行号和场景从开批即绑定，拒绝改输及原号跨批重复扣账", () => {
  const { ledger, send } = isolated();
  send("open");
  const before = ledger.status();
  for (const next of [
    { ...request, scenario: "pairing" as const },
    { ...request, round: 2 as const },
    { ...request, run: id(88), slot: { ...slot, slot: id(88) } }
  ]) {
    expect(() => send("reserve", next)).toThrow();
    expect(() => send("open", next)).toThrow();
  }
  expect(ledger.status().checkpoint).toBe(before.checkpoint);
  ledger.closeBatch({
    batch: request.batch,
    candidate: reservationFor(verifyLabOperation(local, pack(create().proof))).candidate
  });
  expect(() => send("open", { ...request, batch: id(99) })).toThrow();
  expect(ledger.status()).toMatchObject({ batches: 1, rounds: 0 });
});
it("结束后的原号不得再次开批", () => {
  const { ledger, send } = isolated();
  send("open");
  send("reserve");
  const reservation = reservationFor(verifyLabOperation(local, pack(create().proof)));
  ledger.finish(reservation, "passed");
  ledger.closeBatch({ batch: request.batch, candidate: reservation.candidate });
  expect(() => send("open", { ...request, batch: id(99) })).toThrow();
  expect(ledger.status()).toMatchObject({ batches: 1, rounds: 1 });
});
function completion(raw: Buffer) {
  const op = verifyLabOperation(local, raw);
  const common = { devices: [sha(8001), sha(8002)], remaining: 0, stopped: true, unresolved: 0 };
  function signed(role: "writer" | "desktop", report: unknown) {
    const receipt = signLabRecord(
      role,
      {
        ...binding,
        run: op.claim.run,
        request: op.requestHash,
        action: op.action,
        command: op.commandHash,
        result: "done",
        evidence: cleanupHash(role, report)
      },
      identity[role].privateKey
    );
    return { report, receipt };
  }
  return {
    writer: signed("writer", {
      ...common,
      active: 0,
      workbench: true,
      production: true,
      charged: 0,
      archiveVerified: true
    }),
    desktop: signed("desktop", { ...common, a: "revoked", b: "restored", uninstalled: 2 })
  };
}

it.each(["health", "gap", "clock", "manual", "unknown"] as const)(
  "控制端 %s 停止经重新加载仍然生效",
  (why) => {
    const { dir, ledger } = isolated();
    const now = { clock: id(60), elapsedMs: 9, healthy: true, humanActions: 0 };
    initializeSoakQueue(dir, local, ledger.status(), now);
    const open = () =>
      new SoakQueue(
        dir,
        () => local,
        () => now
      );
    if (why === "health") now.healthy = false;
    else if (why === "gap") now.elapsedMs += 300001;
    else if (why === "clock") now.elapsedMs--;
    else if (why === "manual") now.humanActions++;
    else open().stop(why);
    expect(open().inspect().stop).toBe(why);
    now.healthy = true;
    now.elapsedMs += 1;
    expect(open().prepare(pack(create().proof), ledger.status())).toBe(false);
    expect(open().inspect().stop).toBe(why);
    expect(ledger.status().rounds).toBe(0);
  }
);

it.each(["unknown", "unowned", "failed", "passed"] as const)(
  "查询和同号重试反映原终态 %s，不重发",
  (outcome) => {
    const { ledger, send } = isolated();
    send("open");
    send("reserve");
    ledger.finish(reservationFor(verifyLabOperation(local, pack(create().proof))), outcome);
    for (const action of ["query", "reserve"] as const) {
      const op = verifyLabOperation(local, pack(create(action).proof));
      if (outcome === "unknown" || outcome === "unowned") {
        if (action === "reserve") {
          expect(() => send(action)).toThrow();
          continue;
        }
      }
      const replay = send(action);
      expect(replay.fresh).toBe(false);
      expect(verifyLabReceipt(local, "writer", replay.proof, op).result).toBe(
        outcome === "passed" ? "done" : outcome === "failed" ? "denied" : "hold"
      );
    }
    expect(ledger.status().rounds).toBe(1);
  }
);

it.each(["stopped", "exhausted", "failures"] as const)("写作机状态缺 %s 时不得接受准备", (field) => {
  const { dir, ledger } = isolated();
  const monitor = { clock: id(60), elapsedMs: 0, healthy: true, humanActions: 0 };
  initializeSoakQueue(dir, local, ledger.status(), monitor);
  const queue = new SoakQueue(
    dir,
    () => local,
    () => monitor
  );
  const incomplete = { ...ledger.status() };
  Reflect.deleteProperty(incomplete, field);
  expect(() => queue.prepare(pack(create().proof), incomplete)).toThrow();
  expect(queue.inspect().pending).toBeNull();
});

it.each([
  ["首次核验 12 秒后等待 19 秒", 12_000, 19_000, 0, true],
  ["两次各 119 秒", 119_000, 0, 119_000, true],
  ["首次核验 121 秒", 121_000, 0, 0, false],
  ["第二次核验 120 秒", 0, 0, 120_000, false],
  ["累计 299 秒", 0, 270_000, 29_000, true],
  ["累计 300 秒", 0, 270_000, 30_000, false]
] as const)("受管启动时限，执行端领取后%s", (_, first, before, last, allowed) => {
  const { dir, ledger, send } = isolated();
  const monitor = { clock: id(60), elapsedMs: 0, healthy: true, humanActions: 0 };
  initializeSoakQueue(dir, local, ledger.status(), monitor);
  initializeDesktopClaims(dir, local);
  const queue = new SoakQueue(
    dir,
    () => local,
    () => monitor
  );
  const raw = pack(create().proof);
  expect(queue.prepare(raw, ledger.status())).toBe(true);
  send("open");
  const reserved = send("reserve");
  expect(queue.dispatch(raw, reserved.proof, ledger.status())).toBe(true);
  const observe = () => ({
    local,
    observed: {
      manager: local.desktopManager,
      runner: local.desktopRunner,
      windowsA: local.windowsA,
      windowsB: local.windowsB,
      checkpoint: ledger.status().checkpoint,
      stopped: false,
      pack: slot.packages.windows
    }
  });
  const issued = new Set<string>();
  let elapsed = 0;
  const take = (action: "stage" | "start") => {
    const input = pack(create(action).proof);
    return takeDesktopAction(dir, input, raw, reserved.proof, observe, (nonce) => {
      const writer = checkWriterAction(local, input, nonce, ledger, identity.writer.privateKey);
      const controller = queue.confirm(input, nonce, writer, identity.controller.privateKey);
      if (action === "start") {
        issued.add(nonce);
        elapsed += issued.size === 1 ? first : last;
      }
      return { writer, controller };
    });
  };
  expect(take("stage")).toBeTypeOf("function");
  const clock = vi.spyOn(performance, "now").mockImplementation(() => elapsed);
  const enabled = vi.fn();
  const apply = () => {
    const permit = take("start");
    if (!permit) throw Error("未取得当次启动许可");
    elapsed += before;
    permit(enabled);
  };
  try {
    if (allowed) apply();
    else expect(apply).toThrow();
  } finally {
    clock.mockRestore();
  }
  expect(issued.size).toBe(first === 121_000 ? 1 : 2);
  expect(enabled).toHaveBeenCalledTimes(allowed ? 1 : 0);
  expect(ledger.status()).toMatchObject({ pendingRun: request.run, rounds: 1 });
});

it.each(["before-dispatch", "after-stop", "stop-at-commit"] as const)(
  "执行端拒绝 %s 时送达的旧命令",
  (phase) => {
    const { dir, ledger, send } = isolated();
    const monitor = { clock: id(60), elapsedMs: 0, healthy: true, humanActions: 0 };
    initializeSoakQueue(dir, local, ledger.status(), monitor);
    initializeDesktopClaims(dir, local);
    const queue = new SoakQueue(
      dir,
      () => local,
      () => monitor
    );
    const raw = pack(create().proof);
    const stage = pack(create("stage").proof);
    expect(queue.prepare(raw, ledger.status())).toBe(true);
    send("open");
    const first = send("reserve");
    if (phase !== "before-dispatch") {
      expect(queue.dispatch(raw, first.proof, ledger.status())).toBe(true);
      if (phase === "after-stop") queue.stop();
    }
    // 独立连接只看到已经提交的意图，模拟执行端在事务提交期间出现停用标记。
    const probe = new DatabaseSync(join(dir, "lab-desktop", "usage.sqlite"), { readOnly: true });
    const committed = () => Boolean(probe.prepare("SELECT 1 FROM claims WHERE run=?").get(request.run));
    const observe = () => ({
      local,
      observed: {
        manager: local.desktopManager,
        runner: local.desktopRunner,
        windowsA: local.windowsA,
        windowsB: local.windowsB,
        checkpoint: ledger.status().checkpoint,
        stopped: phase === "stop-at-commit" && committed(),
        pack: slot.packages.windows
      }
    });
    const refresh = (nonce: string) => {
      const writer = checkWriterAction(local, stage, nonce, ledger, identity.writer.privateKey);
      const controller = queue.confirm(stage, nonce, writer, identity.controller.privateKey);
      return { writer, controller };
    };
    try {
      expect(() => claimDesktopAction(dir, stage, raw, first.proof, observe, refresh)).toThrow();
      expect(committed()).toBe(phase === "stop-at-commit");
      if (phase === "stop-at-commit") {
        expect(
          claimDesktopAction(
            dir,
            stage,
            raw,
            first.proof,
            () => {
              const v = observe();
              v.observed.stopped = false;
              return v;
            },
            refresh
          )
        ).toBe(false);
      }
    } finally {
      probe.close();
    }
  }
);

it.each(["prepare", "dispatch", "stage", "start"] as const)(
  "控制端 %s 提交后另一连接已确认停用，不交付旧结果",
  (phase) => {
    const { dir, ledger, send } = isolated();
    const now = { clock: id(60), elapsedMs: 1, healthy: true, humanActions: 0 };
    initializeSoakQueue(dir, local, ledger.status(), now);
    const peer = new SoakQueue(
      dir,
      () => local,
      () => now
    );
    let reads = 0;
    let stopped: string | null = null;
    const q = new SoakQueue(
      dir,
      () => {
        if (++reads === 2) stopped = peer.stop().stop;
        return local;
      },
      () => now
    );
    const raw = pack(create().proof);
    if (phase === "prepare") expect(q.prepare(raw, ledger.status())).toBe(false);
    else {
      expect(peer.prepare(raw, ledger.status())).toBe(true);
      send("open");
      const first = send("reserve");
      if (phase === "dispatch") expect(q.dispatch(raw, first.proof, ledger.status())).toBe(false);
      else {
        expect(peer.dispatch(raw, first.proof, ledger.status())).toBe(true);
        const input = pack(create(phase).proof);
        const writer = checkWriterAction(local, input, sha(79), ledger, identity.writer.privateKey);
        expect(() => q.confirm(input, sha(79), writer, identity.controller.privateKey)).toThrow();
      }
    }
    expect(stopped).toBe("manual");
    expect(peer.inspect()).toMatchObject({ stop: "manual", pending: { run: request.run } });
    expect(ledger.status().rounds).toBe(phase === "prepare" ? 0 : 1);
  }
);

it("控制端最终提交耗尽探活窗口时不允许开批，已准备的原号保留", () => {
  const { dir, ledger } = isolated();
  const now = { clock: id(60), elapsedMs: 1, healthy: true, humanActions: 0 };
  initializeSoakQueue(dir, local, ledger.status(), now);
  let calls = 0;
  const q = new SoakQueue(
    dir,
    () => local,
    () => {
      // 最后一次采样后模拟数据库提交一直阻塞，不移动任何系统时钟。
      if (++calls === 3) vi.advanceTimersByTime(300001);
      return now;
    }
  );
  const input = pack(create().proof);
  vi.useFakeTimers({ toFake: ["performance"] });
  try {
    expect(q.prepare(input, ledger.status())).toBe(false);
    expect(q.inspect()).toMatchObject({ stop: "gap", pending: { started: null } });
    expect(ledger.status().rounds).toBe(0);
  } finally {
    vi.useRealTimers();
  }
});

it("控制端重开后仍按提交复核时的最新采样拒绝计时回退", () => {
  const { dir, ledger, send } = isolated();
  const now = { clock: id(60), elapsedMs: 1, healthy: true, humanActions: 0 };
  initializeSoakQueue(dir, local, ledger.status(), now);
  let count = 0;
  const q = new SoakQueue(
    dir,
    () => local,
    () => {
      if (++count === 2) now.elapsedMs = 1001;
      return now;
    }
  );
  const raw = pack(create().proof);
  expect(q.prepare(raw, ledger.status())).toBe(true);
  send("open");
  const first = send("reserve");
  now.elapsedMs = 801;
  const reopened = new SoakQueue(
    dir,
    () => local,
    () => now
  );
  expect(reopened.dispatch(raw, first.proof, ledger.status())).toBe(false);
  expect(reopened.inspect()).toMatchObject({ stop: "clock", pending: { started: null } });
  expect(ledger.status().rounds).toBe(1);
});

it.each(["prepare", "dispatch", "check"] as const)("控制端在 %s 提交期间失联，留原号且不放行", (phase) => {
  const { dir, ledger, send } = isolated();
  let lost = false;
  let reads = 0;
  const monitor = () => ({
    clock: id(60),
    elapsedMs: 100 + reads,
    healthy: !lost || ++reads === 1,
    humanActions: 0
  });
  initializeSoakQueue(dir, local, ledger.status(), monitor());
  const q = new SoakQueue(dir, () => local, monitor);
  const raw = pack(create().proof);
  lost = phase === "prepare";
  const prepared = q.prepare(raw, ledger.status());
  if (phase === "prepare") expect(prepared).toBe(false);
  else {
    expect(prepared).toBe(true);
    send("open");
    const first = send("reserve");
    lost = phase === "dispatch";
    const accepted = q.dispatch(raw, first.proof, ledger.status());
    if (phase === "dispatch") expect(accepted).toBe(false);
    else {
      expect(accepted).toBe(true);
      lost = true;
      const input = pack(create("stage").proof);
      const writer = checkWriterAction(local, input, sha(79), ledger, identity.writer.privateKey);
      expect(() => q.confirm(input, sha(79), writer, identity.controller.privateKey)).toThrow();
    }
  }
  lost = false;
  expect(q.inspect()).toMatchObject({ stop: "health", pending: { run: request.run } });
  expect(ledger.status().rounds).toBe(phase === "prepare" ? 0 : 1);
});

it.each(["prepare", "dispatch", "clean", "late"] as const)(
  "正常探活不延长相邻回收窗口 %s",
  (phase) => {
    const { dir, ledger, send, clock } = isolated();
    const now = { clock: id(60), elapsedMs: 0, healthy: true, humanActions: 0 };
    initializeSoakQueue(dir, local, ledger.status(), now);
    const q = new SoakQueue(
      dir,
      () => local,
      () => now
    );
    function advance(ms: number) {
      // 探活与整点错开，确保由被测的准备、派发或回收操作首次检查边界。
      while (now.elapsedMs + 299900 < ms) {
        now.elapsedMs += 299900;
        clock.uptimeMs = now.elapsedMs;
        expect(q.inspect().stop).toBeNull();
      }
      now.elapsedMs = ms;
      clock.uptimeMs = ms;
    }
    type Input = NonNullable<Parameters<typeof create>[1]>;
    const raw = (v: Input) => pack(create("reserve", v).proof);
    const complete = (v: Input) => {
      const claim = reservationFor(verifyLabOperation(local, raw(v)));
      ledger.finish(claim, "passed");
      if (v === request) ledger.closeBatch({ batch: claim.batch, candidate: claim.candidate });
      const collect = pack(create("collect", v).proof);
      const query = pack(create("query", v).proof);
      const outcome = send("query", v).proof;
      expect(q.complete(collect, { ...completion(collect), query, outcome }, ledger.status())).toBe(true);
    };
    expect(q.prepare(raw(request), ledger.status())).toBe(true);
    send("open");
    expect(q.dispatch(raw(request), send("reserve").proof, ledger.status())).toBe(true);
    advance(10);
    complete(request);
    const second = { ...request, run: id(19), batch: id(20), slot: { ...slot, slot: id(19) } };
    const edge = 10 + 8 * hour;
    if (phase === "prepare") {
      advance(edge + 1);
      expect(q.prepare(raw(second), ledger.status())).toBe(false);
      expect(ledger.status().rounds).toBe(1);
    } else {
      advance(2 * hour);
      expect(q.prepare(raw(second), ledger.status())).toBe(true);
      send("open", second);
      const proof = send("reserve", second).proof;
      if (phase === "late") {
        expect(q.dispatch(raw(second), proof, ledger.status())).toBe(true);
        initializeDesktopClaims(dir, local);
        advance(edge - 700);
        const input = pack(create("stage", second).proof);
        const observed = {
          manager: local.desktopManager,
          runner: local.desktopRunner,
          windowsA: local.windowsA,
          windowsB: local.windowsB,
          checkpoint: ledger.status().checkpoint,
          pack: slot.packages.windows,
          stopped: false
        };
        const refresh = (nonce: string) => {
          const writer = checkWriterAction(local, input, nonce, ledger, identity.writer.privateKey);
          const controller = q.confirm(input, nonce, writer, identity.controller.privateKey);
          expect(controller.remainingMs).toBe(700);
          expect(writer.status.remainingMs).toBeGreaterThan(3600000);
          return { controller, writer };
        };
        expect(() =>
          claimDesktopAction(dir, input, raw(second), proof, () => ({ local, observed }), refresh)
        ).toThrow();
        expect(ledger.status().rounds).toBe(2);
        return;
      }
      if (phase === "clean") {
        expect(q.dispatch(raw(second), proof, ledger.status())).toBe(true);
        advance(edge);
        complete(second);
        expect(q.inspect().completed).toBe(2);
        return;
      }
      advance(edge);
      expect(q.dispatch(raw(second), proof, ledger.status())).toBe(false);
      expect(q.inspect().pending?.started).toBeNull();
    }
    expect(q.inspect().stop).toBe("gap");
  },
  20000
);

it.each([37, 45])("%i 轮逐次扣账和签名核验，丢预扣回执不重复启动", verifyCampaign, 120000);

async function verifyCampaign(length: number) {
  const dir = mkdtempSync(join(tmpdir(), "nm-uat-"));
  onTestFinished(() => {
    rmSync(dir, { recursive: true, force: true });
  });
  initializeLabLedger(dir, binding.generation);
  const bootId = "fd0739ad-6086-41bb-bd7a-835c4bd43ed0";
  let uptimeMs = 0;
  const ledger = new LabLedger(dir, binding.generation, () => ({ bootId, uptimeMs }));
  const monitor = { clock: id(60), elapsedMs: 0, healthy: true, humanActions: 0 };
  const extend = length === 45 ? true : undefined;
  initializeSoakQueue(dir, local, ledger.status(), monitor, extend);
  initializeDesktopClaims(dir, local);
  const reopen = () =>
    new SoakQueue(
      dir,
      () => local,
      () => monitor
    );
  const pulse = (to: number) => {
    while (monitor.elapsedMs + 300000 < to) {
      monitor.elapsedMs += 300000;
      expect(reopen().inspect().stop).toBeNull();
    }
    monitor.elapsedMs = to;
  };
  let starts = 0;
  let accepted: unknown;
  for (const [i, row] of timeline(length).entries()) {
    const step = soakStep(i, extend);
    uptimeMs = row.startMs;
    const sourceForBuild = { ...source, commit: row.source };
    const n = signLabRecord(
      "native",
      { ...nativeRecord, source: sourceForBuild },
      identity.native.privateKey
    );
    const c = signLabRecord("cross", { ...crossRecord, source: sourceForBuild }, identity.cross.privateKey);
    const input = {
      ...request,
      run: row.run,
      slot: { ...slot, slot: row.run },
      batch: row.batch,
      build: step.build,
      round: step.round,
      nativeProof: proofHash(n),
      crossProof: proofHash(c)
    };
    const command = (action: LabAction) => pack({ ...create(action, input).proof, native: n, cross: c });
    const once = (raw: Buffer) => reserveSignedRun(local, raw, ledger, identity.writer.privateKey);
    const open = command("open");
    pulse(row.startMs);
    const queue = reopen();
    const reserve = command("reserve");
    const status = ledger.status();
    if (i > 0) {
      expect(() => queue.prepare(reserve, { ...status, failures: 1 })).toThrow();
      expect(reopen().inspect().pending).toBeNull();
    }
    if (i === 37 || i === 41) {
      const changed = signLabRecord(
        "native",
        { ...nativeRecord, source: sourceForBuild, tools: sha(1234) },
        identity.native.privateKey
      );
      const switched = pack({
        ...create("reserve", { ...input, nativeProof: proofHash(changed) }).proof,
        native: changed,
        cross: c
      });
      expect(verifyLabOperation(local, switched).commit).toBe(row.source);
      expect(() => queue.prepare(switched, status)).toThrow();
      expect(reopen().inspect().pending).toBeNull();
    }
    expect(() => queue.prepare(reserve, { ...status, checkpoint: sha(888) })).toThrow();
    expect(queue.prepare(reserve, status)).toBe(true);
    expect(reopen().prepare(reserve, status)).toBe(false);
    if (row.startMs === row.batchOpenedMs) expect(once(open).fresh).toBe(true);
    const raw = command("reserve");
    const first = once(raw);
    expect(first.fresh).toBe(true);
    expect(() => queue.dispatch(raw, first.proof, status)).toThrow();
    if (i > 0) expect(() => queue.dispatch(raw, first.proof, { ...ledger.status(), failures: 1 })).toThrow();
    expect(queue.dispatch(raw, first.proof, ledger.status())).toBe(true);
    expect(reopen().dispatch(raw, first.proof, ledger.status())).toBe(false);
    const observed = {
      manager: local.desktopManager,
      runner: local.desktopRunner,
      windowsA: local.windowsA,
      windowsB: local.windowsB,
      stopped: false,
      checkpoint: ledger.status().checkpoint,
      pack: slot.packages[step.build]
    };
    const op = verifyDesktopReservation(local, raw, first.proof, observed);
    const observation = () => ({ local, observed });
    const refresh = (action: "stage" | "start", nonce: string) => {
      const stepCommand = command(action);
      const writer = checkWriterAction(local, stepCommand, nonce, ledger, identity.writer.privateKey);
      return {
        writer,
        controller: queue.confirm(stepCommand, nonce, writer, identity.controller.privateKey)
      };
    };
    const claimOnce = (action: "stage" | "start", stopped = false) =>
      claimDesktopAction(
        dir,
        command(action),
        raw,
        first.proof,
        () => ({
          local,
          observed: { ...observed, stopped }
        }),
        (nonce) => refresh(action, nonce)
      );
    if (i === 0) {
      const previous = refresh("stage", sha(999));
      expect(() =>
        claimDesktopAction(dir, command("stage"), raw, first.proof, observation, (nonce) => {
          const live = refresh("stage", nonce);
          return { ...live, controller: { ...live.controller, remainingMs: 5000 } };
        })
      ).toThrow();
      expect(() =>
        claimDesktopAction(dir, command("stage"), raw, first.proof, observation, () => previous)
      ).toThrow();
      expect(() =>
        claimDesktopAction(dir, command("stage"), raw, first.proof, observation, (nonce) =>
          refresh("start", nonce)
        )
      ).toThrow();
      expect(() =>
        claimDesktopAction(dir, command("stage"), raw, first.proof, observation, (nonce) => ({
          ...refresh("stage", nonce),
          controller: previous.controller
        }))
      ).toThrow();
      expect(() => claimOnce("start")).toThrow();
      expect(() => claimOnce("stage", true)).toThrow();
    }
    expect(claimOnce("stage")).toBe(true);
    expect(claimOnce("stage")).toBe(false);
    expect(() => claimOnce("start", true)).toThrow();
    expect(claimOnce("start")).toBe(true);
    expect(claimOnce("start")).toBe(false);
    const claim = reservationFor(op);
    const replay = once(raw);
    expect(replay.fresh).toBe(false);
    expect(() => verifyDesktopReservation(local, raw, replay.proof, observed)).toThrow();
    if (i === 0) {
      const check = command("query");
      const pending = once(check);
      expect(verifyLabReceipt(local, "writer", pending.proof, verifyLabOperation(local, check)).result).toBe(
        "hold"
      );
      expect(verifyLabReceipt(local, "writer", replay.proof, op).result).toBe("hold");
      for (const change of [
        { stopped: true },
        { windowsB: local.windowsA },
        { manager: sha(99) },
        { pack: sha(75) },
        { checkpoint: sha(2) }
      ])
        expect(() => verifyDesktopReservation(local, raw, first.proof, { ...observed, ...change })).toThrow();
      const conflict = pack({
        ...create("reserve", { ...input, scenario: "pairing" }).proof,
        native: n,
        cross: c
      });
      expect(() => once(conflict)).toThrow();
      expect(() => reserveSignedRun(local, raw, ledger, identity.native.privateKey)).toThrow();
    }
    starts++;
    const early = once(command("query"));
    uptimeMs = row.cleanMs;
    ledger.finish(claim, "passed");
    expect(() => claimOnce("start")).toThrow();
    const query = command("query");
    const result = once(query);
    expect(result.fresh).toBe(false);
    expect(verifyLabReceipt(local, "writer", result.proof, verifyLabOperation(local, query)).result).toBe(
      "done"
    );
    expect(() =>
      verifyDesktopReservation(local, raw, first.proof, {
        ...observed,
        checkpoint: ledger.status().checkpoint
      })
    ).toThrow();
    if (i === 0 || i % 4 === 0) ledger.closeBatch({ batch: row.batch, candidate: claim.candidate });
    pulse(row.cleanMs);
    const collect = command("collect");
    const evidence = { ...completion(collect), query, outcome: result.proof };
    expect(() =>
      reopen().complete(collect, { ...evidence, outcome: early.proof }, ledger.status())
    ).toThrow();
    if (i === 0) {
      expect(() =>
        reopen().complete(collect, { ...evidence, outcome: first.proof }, ledger.status())
      ).toThrow();
      expect(() =>
        reopen().complete(collect, { ...evidence, desktop: evidence.writer }, ledger.status())
      ).toThrow();
      expect(() =>
        reopen().complete(
          collect,
          { ...evidence, writer: { ...evidence.writer, receipt: first.proof } },
          ledger.status()
        )
      ).toThrow();
      expect(() =>
        reopen().complete(collect, evidence, { ...ledger.status(), pendingRun: row.run })
      ).toThrow();
      expect(reopen().inspect().pending?.run).toBe(row.run);
    }
    expect(queue.complete(collect, evidence, ledger.status())).toBe(true);
    expect(reopen().complete(collect, evidence, ledger.status())).toBe(false);
    if (i === 36) {
      const state = reopen().inspect();
      accepted = state.acceptance;
      expect(accepted).toMatchObject({ completed: 37, elapsedMs: 72.25 * hour });
      expect(state.status).toBe(extend ? "waiting" : "completed");
      expect(state.next).toEqual(extend ? soakStep(37, true) : null);
    }
  }
  expect(soakProgress(reopen().inspect().records, extend).next).toBeNull();
  expect(starts).toBe(length);
  expect(reopen().inspect()).toMatchObject({
    next: null,
    completed: length,
    acceptance: accepted,
    stop: null,
    pending: null,
    elapsedMs: ((length - 1) * 2 + 0.25) * hour
  });
  expect(ledger.status()).toMatchObject({
    batches: extend ? 12 : 10,
    rounds: length,
    stopped: null,
    pendingRun: null,
    exhausted: !!extend
  });
  // 无论来宾是否还有剩余额度，重新接手只能服从队列固化的终点。
  const forbidden = () => {
    throw Error("计划结束后不得再选版或查回");
  };
  const final = await runControllerSchedule(reopen(), new AbortController().signal, {
    select: forbidden,
    resume: forbidden
  });
  expect(final).toMatchObject({ status: "completed", completed: length, acceptance: accepted });
  expect(reopen().stop().acceptance).toEqual(accepted);
}

const hour = 3600000;
function timeline(length = 37) {
  return Array.from({ length }, (_, i) => {
    const group = i === 0 ? 0 : 1 + Math.floor((i - 1) / 4);
    const nth = i === 0 ? 0 : (i - 1) % 4;
    const candidate = group < 3 ? 1 : group < 6 ? 2 : 3;
    return {
      ...binding,
      clock: id(6),
      batch: id(group + 100),
      run: id(i + 300),
      build: nth < 2 ? "windows" : "linux",
      round: (nth % 2) + 1,
      source: String(candidate).repeat(40),
      candidate: sha(candidate),
      startMs: 2 * i * hour,
      cleanMs: (2 * i + 0.25) * hour,
      batchOpenedMs: 2 * (i - nth) * hour,
      production: true,
      workbench: true,
      proof: sha(600 + i),
      retired: 2,
      clean: true,
      humanActions: 0,
      charged: 0,
      unresolved: 0,
      healthContinuous: true
    };
  });
}
it("仅新队列可续跑两批，保留原始 37 轮验收，不能换包或补齐前三个来源", () => {
  const rows = timeline(45);
  expect(() => soakProgress(rows)).toThrow();
  expect(soakProgress(rows.slice(0, 37), true).next).toMatchObject({
    index: 37,
    batch: 11,
    dueMs: 74 * hour
  });
  expect(soakProgress(rows, true)).toEqual({ completed: 45, next: null, elapsedMs: 88.25 * hour });
  expect(() => soakProgress(timeline(46), true)).toThrow();
  expect(() => soakStep(45, true)).toThrow();
  for (const changed of [{ source: "4".repeat(40), candidate: sha(4) }, { candidate: sha(4) }]) {
    expect(() =>
      soakProgress(
        rows.map((r, i) => (i >= 41 ? { ...r, ...changed } : r)),
        true
      )
    ).toThrow();
  }
  expect(() =>
    soakProgress(
      rows.map((r, i) =>
        i < 37 && r.source === "3".repeat(40) ? { ...r, source: "2".repeat(40), candidate: sha(2) } : r
      ),
      true
    )
  ).toThrow();
});

it("三日排程包含 37 轮、10 批和最终候选四次实跑，模拟只验证规则", () => {
  const rows = timeline();
  for (let i = 0; i < 37; i++)
    expect(soakProgress(rows.slice(0, i)).next).toMatchObject({
      index: i,
      dueMs: i * 2 * hour,
      build: rows[i]?.build,
      round: rows[i]?.round
    });
  expect(soakProgress(rows)).toEqual({ next: null, elapsedMs: 72.25 * hour, completed: 37 });
  expect(() => soakStep(37)).toThrow();
  for (const bad of [
    { run: id(300) },
    { proof: sha(600) },
    { humanActions: 1 },
    { clean: false },
    { unresolved: 1 },
    { charged: 1 },
    { healthContinuous: false },
    { production: false },
    { workbench: false },
    { generation: 9 },
    { clock: id(8) },
    { batch: id(201) },
    { round: 1 },
    { candidate: sha(9) },
    { startMs: 72 * hour - 1 },
    { cleanMs: 74 * hour }
  ]) {
    expect(() => soakProgress(rows.map((v, i) => (i === 36 ? { ...v, ...bad } : v)))).toThrow();
  }
  expect(() => soakProgress(rows.map((v) => ({ ...v, source: "5".repeat(40) })))).toThrow();
});
