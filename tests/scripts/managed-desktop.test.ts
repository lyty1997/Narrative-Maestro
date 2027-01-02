/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：对照同版双包、未选包损坏、错回执、丢响应及中途停用，核实实际交付次数。
 */
import { generateKeyPairSync } from "node:crypto";
import {
  existsSync,
  copyFileSync,
  readdirSync,
  renameSync,
  unlinkSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { digest, packageFor } from "../../scripts/native/package.ts";
import { initializeLabLedger, LabLedger } from "../../scripts/cross-machine/lab-ledger.ts";
import {
  candidateId,
  labPolicy,
  proofHash,
  signLabRecord,
  verifyLabOperation,
  verifyLabReceipt,
  type LabAction
} from "../../scripts/cross-machine/lab-admission.ts";
import { checkWriterAction, reserveSignedRun } from "../../scripts/cross-machine/lab-reservation.ts";
import { initializeDesktopClaims } from "../../scripts/cross-machine/lab-desktop.ts";
import { initializeSoakQueue, SoakQueue } from "../../scripts/cross-machine/lab-controller.ts";
import {
  stageDesktop,
  startDesktop,
  readDesktopStage,
  type DesktopManager
} from "../../scripts/cross-machine/managed-desktop.ts";
import { verifyWindowsBuild } from "../../scripts/cross-machine/desktop-packages.ts";
import { packageTotal } from "../../scripts/cross-machine/desktop-intake.ts";
import { windowsInbox } from "../../scripts/cross-machine/desktop-inbox.ts";
import { desktopRuntimeHash, desktopTask } from "../../scripts/cross-machine/managed-task.ts";
import { cleanupHash } from "../../scripts/cross-machine/lab-soak.ts";

const pack = (input: unknown) => Buffer.from(JSON.stringify(input));
const win = packageFor("win32");
const version = "1.5.15";
function files(root: string, build: string) {
  const dir = join(root, build);
  mkdirSync(dir);
  const names = win.files.filter((n) => n !== "maestro-use.lock");
  const hashes = Object.fromEntries(
    names.map((n) => {
      writeFileSync(join(dir, n), n + build);
      return [n, digest(n + build)];
    })
  );
  const bytes = pack({ version, arch: "x64", protocol: 2, platform: "win32", files: hashes });
  writeFileSync(join(dir, "manifest.json"), bytes);
  writeFileSync(join(dir, win.setup), build);
  return digest(digest(build) + ":" + digest(bytes));
}

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "nm-stage-"));
  onTestFinished(() => {
    rmSync(root, { recursive: true, force: true });
  });
  const incoming = join(root, "incoming");
  mkdirSync(incoming);
  mkdirSync(join(root, "runs"));
  const temp = join(root, "input");
  mkdirSync(temp);
  const packages = { windows: files(temp, "windows"), linux: files(temp, "linux") };
  const key = () => generateKeyPairSync("ed25519");
  const keys = { controller: key(), native: key(), cross: key(), writer: key(), desktop: key() };
  const binding = { generation: 1, campaign: "a".repeat(24) };
  const managers = {
    writerManager: digest("m1"),
    writerRunner: digest("r1"),
    desktopManager: digest("m2"),
    desktopRunner: digest("r2")
  };
  const local = labPolicy.parse({
    ...binding,
    ...managers,
    keys: Object.fromEntries(
      Object.entries(keys).map(([role, k]) => [
        role,
        k.publicKey.export({ type: "spki", format: "der" }).toString("base64url")
      ])
    ),
    enabled: true,
    writerUid: 1001,
    revoked: [],
    windowsA: "S-1-5-21-1-2-3-1003",
    windowsB: "S-1-5-21-1-2-3-1004"
  });
  const source = {
    version,
    repository: "lyty1997/Narrative-Maestro",
    commit: "a".repeat(40),
    lock: digest("lock"),
    adapter: digest("adapter"),
    migrations: digest("db")
  } as const;
  const native = signLabRecord(
    "native",
    { ...binding, source, package: packages.windows, tools: digest("one") },
    keys.native.privateKey
  );
  const cross = signLabRecord(
    "cross",
    { ...binding, source, package: packages.linux, tools: digest("two"), workbench: digest("web") },
    keys.cross.privateKey
  );
  const run = "b".repeat(24);
  const windows = { user: "nm-lab-a", instance: "35d23f71-14f3-4621-a6ff-ec6451273084" };
  const slot = {
    slot: run,
    version,
    packages,
    windows,
    windowsB: { ...windows, user: "nm-lab-b" },
    writer: "192.168.0.164",
    linux: { user: "nm-lab-writer", instance: "f08d2de2-0bfe-45ec-8f01-81e3c3a257f1" },
    hostKey: "a80cd622338b5ecedf8b1a137196f5132555015cbdbec8f8a44f013286d1fe51"
  };
  const claim = {
    ...binding,
    ...managers,
    slot,
    run,
    batch: "c".repeat(24),
    nativeProof: proofHash(native),
    crossProof: proofHash(cross),
    build: "windows",
    round: 1,
    scenario: "workbench"
  } as const;
  const controller = signLabRecord("controller", claim, keys.controller.privateKey);
  const request = proofHash(controller);
  const cmd = (action: LabAction) =>
    pack({
      native,
      cross,
      controller,
      command: signLabRecord("command", { ...binding, run, request, action }, keys.controller.privateKey)
    });
  const id = candidateId(claim);
  const dir = join(incoming, id);
  renameSync(temp, dir);
  initializeLabLedger(root, 1);
  initializeDesktopClaims(root, local);
  const ledger = new LabLedger(root, 1, () => ({
    bootId: "fd0739ad-6086-41bb-bd7a-835c4bd43ed0",
    uptimeMs: 1
  }));
  const now = () => ({ clock: run, elapsedMs: 1, healthy: true, humanActions: 0 });
  initializeSoakQueue(root, local, ledger.status(), now());
  const queue = new SoakQueue(root, () => local, now);
  const reserve = cmd("reserve"),
    stage = cmd("stage"),
    start = cmd("start");
  expect(queue.prepare(reserve, ledger.status())).toBe(true);
  reserveSignedRun(local, cmd("open"), ledger, keys.writer.privateKey);
  const reserved = reserveSignedRun(local, reserve, ledger, keys.writer.privateKey).proof;
  expect(queue.dispatch(reserve, reserved, ledger.status())).toBe(true);
  const task = { reserve, reserved, stage };
  const selected = join(root, "runs", run);
  const host = (raw: Uint8Array): DesktopManager => ({
    base: root,
    privateDir: root,
    key: keys.desktop.privateKey,
    observe: () => ({
      local,
      observed: {
        windowsA: local.windowsA,
        windowsB: local.windowsB,
        manager: local.desktopManager,
        runner: local.desktopRunner,
        checkpoint: ledger.status().checkpoint,
        pack: packages.windows,
        stopped: false
      }
    }),
    refresh: (nonce) => {
      const writer = checkWriterAction(local, raw, nonce, ledger, keys.writer.privateKey);
      return { writer, controller: queue.confirm(raw, nonce, writer, keys.controller.privateKey) };
    }
  });
  const op = verifyLabOperation(local, stage);
  const origin = (evidence = id) =>
    signLabRecord(
      "writer",
      { ...binding, request, run, action: "stage", command: op.commandHash, result: "done", evidence },
      keys.writer.privateKey
    );
  const launch = vi.fn();
  const issue = (proof = origin()) => startDesktop(host(start), task, start, proof, launch);
  const stageNow = () => stageDesktop(host(stage), task, "sealed");
  return {
    root,
    collect: () => {
      const raw = cmd("collect");
      const reported = {
        devices: [digest("a"), digest("b")],
        stopped: true,
        remaining: 0,
        unresolved: 0,
        production: true,
        workbench: true,
        charged: 0,
        active: 0,
        archiveVerified: true
      };
      const receipt = signLabRecord(
        "writer",
        {
          ...binding,
          request,
          run,
          action: "collect",
          command: verifyLabOperation(local, raw).commandHash,
          result: "done",
          evidence: cleanupHash("writer", reported)
        },
        keys.writer.privateKey
      );
      return { raw, reported, receipt };
    },
    dir,
    selected,
    packages,
    stageNow,
    issue,
    origin,
    launch,
    task,
    host,
    local,
    op,
    queue,
    start,
    ledger
  };
}

it("两包共同计入 2 GiB 限额，清单 64 KiB 和每个文件 512 MiB 均不得越界", () => {
  const limit = 512 * 1024 * 1024;
  const total = packageTotal(limit * 3, win.setup, limit);
  expect(total).toBe(limit * 4);
  expect(() => packageTotal(total, win.client, 1)).toThrow();
  expect(() => packageTotal(0, win.client, limit + 1)).toThrow();
  expect(packageTotal(0, "manifest.json", 65536)).toBe(65536);
  expect(() => packageTotal(0, "manifest.json", 65537)).toThrow();
});

it("固定收件程序拒绝其他目录，默认入口不能使用已封存的本机夹具代收", () => {
  const f = transferred();
  expect(() => windowsInbox.owners(f.inbox)).toThrow();
  expect(() => stageDesktop(f.host(f.task.stage), f.task)).toThrow();
  expect(existsSync(join(f.selected, "stage.json"))).toBe(false);
  expect(f.launch).not.toHaveBeenCalled();
});

function transferred() {
  const f = fixture();
  const inbox = join(f.root, "transfer", "inbox");
  mkdirSync(inbox, { recursive: true });
  for (const build of ["windows", "linux"]) {
    const dir = join(f.dir, build);
    for (const file of readdirSync(dir))
      copyFileSync(join(dir, file), join(inbox, f.op.claim.run + "." + build + "." + file));
  }
  const owners = vi.fn(() => true);
  const receive = () => stageDesktop(f.host(f.task.stage), f.task, { owners });
  return { ...f, inbox, receive, owners };
}

it("只从本轮平铺收件区接纳双包，原件丢失后原号只能读回已选结果", () => {
  const f = transferred();
  renameSync(f.dir, f.dir + "-offline");
  const receipt = f.receive();
  expect(readdirSync(f.inbox)).toEqual([]);
  expect(f.owners).toHaveBeenCalledTimes(3);
  renameSync(f.inbox, f.inbox + "-removed");
  expect(f.receive()).toEqual(receipt);
  expect(f.owners).toHaveBeenCalledTimes(3);
  expect(f.issue()).toBe(true);
  expect(f.launch).toHaveBeenCalledTimes(1);
});

it("双包核验后传送原件换成同名副本，保留现场且不交付选版", () => {
  const f = transferred();
  const source = join(f.inbox, f.op.claim.run + ".linux." + win.setup);
  const old = join(f.root, "old");
  const host = f.host(f.task.stage);
  let calls = 0;
  const delayed = {
    ...host,
    refresh(nonce: string) {
      const answer = host.refresh(nonce);
      if (++calls === 2) {
        renameSync(source, old);
        copyFileSync(old, source);
      }
      return answer;
    }
  };
  const files = readdirSync(f.inbox);
  expect(() => stageDesktop(delayed, f.task, { owners: f.owners })).toThrow();
  expect(calls).toBe(2);
  expect(readdirSync(f.inbox)).toEqual(files);
  expect(existsSync(join(f.selected, "stage.json"))).toBe(false);
  expect(f.receive).toThrow();
  expect(f.launch).not.toHaveBeenCalled();
});

it.each([
  "wrong-user",
  "changed-user",
  "run",
  "extra",
  "hardlink",
  "missing",
  "cross",
  "manifest",
  "stop"
] as const)("平铺收件 %s 拒绝后不签回执、不借用本机其他候选", (fault) => {
  const f = transferred();
  const source = join(f.inbox, f.op.claim.run + ".linux." + win.setup);
  if (fault === "wrong-user") f.owners.mockReturnValue(false);
  if (fault === "changed-user") f.owners.mockReturnValueOnce(true).mockReturnValue(false);
  if (fault === "run") renameSync(source, join(f.inbox, "c".repeat(24) + ".linux." + win.setup));
  if (fault === "extra") writeFileSync(join(f.inbox, "extra.exe"), "not listed");
  if (fault === "hardlink") linkSync(source, join(f.root, "other"));
  if (fault === "missing") unlinkSync(source);
  if (fault === "cross") writeFileSync(source, "wrong");
  if (fault === "manifest")
    writeFileSync(join(f.inbox, f.op.claim.run + ".windows.manifest.json"), Buffer.alloc(65537));
  if (fault === "stop")
    f.owners.mockImplementationOnce(() => {
      f.queue.stop();
      return true;
    });
  expect(f.receive).toThrow();
  expect(existsSync(join(f.selected, "stage.json"))).toBe(false);
  expect(f.issue).toThrow();
  expect(f.launch).not.toHaveBeenCalled();
  expect(f.ledger.status().rounds).toBe(1);
});

it("未核实预扣或控制端已经停机时不访问传送文件", () => {
  const f = transferred();
  f.queue.stop();
  expect(f.receive).toThrow();
  expect(f.owners).not.toHaveBeenCalled();
  expect(existsSync(f.selected)).toBe(false);
});

it.each(["stage", "receipt", "start"] as const)(
  "等待签名复核时受管交叉包损坏，%s 不能交付或启动",
  (point) => {
    const f = transferred();
    const launching = point === "start";
    if (launching) f.receive();
    const host = f.host(launching ? f.start : f.task.stage);
    const at = point === "receipt" ? 3 : 2;
    let count = 0;
    const delayed: DesktopManager = {
      ...host,
      refresh(nonce) {
        const result = host.refresh(nonce);
        if (++count === at) writeFileSync(join(f.selected, "packages", "linux", win.setup), "changed");
        return result;
      }
    };
    const receive = () =>
      launching
        ? startDesktop(delayed, f.task, f.start, f.origin(), f.launch)
        : stageDesktop(delayed, f.task, { owners: f.owners });
    expect(receive).toThrow();
    expect(count).toBe(at);
    if (point === "stage") expect(existsSync(join(f.selected, "stage.json"))).toBe(false);
    expect(f.receive).toThrow();
    expect(f.issue).toThrow();
    expect(f.launch).not.toHaveBeenCalled();
  }
);

it("固定任务的整树摘要涵盖嵌套文件，链接、额外执行器和缺少入口不能冒充核准版", () => {
  const { root } = fixture();
  const dir = join(root, "runtime");
  mkdirSync(dir);
  const node = join(dir, "node.exe");
  writeFileSync(node, "node");
  expect(() => desktopRuntimeHash(dir)).toThrow();
  writeFileSync(join(dir, "windows-task.mjs"), "task");
  mkdirSync(join(dir, "sub"));
  writeFileSync(join(dir, "sub", "a"), "a");
  const expected = digest(
    ["node.exe\0" + digest("node"), "sub/a\0" + digest("a"), "windows-task.mjs\0" + digest("task")].join(
      "\n"
    ) + "\n"
  );
  expect(desktopRuntimeHash(dir)).toBe(expected);
  writeFileSync(join(dir, "sub", "next"), "new");
  expect(desktopRuntimeHash(dir)).not.toBe(expected);
  linkSync(node, join(dir, "copy"));
  expect(() => desktopRuntimeHash(dir)).toThrow();
});

it.each(["nm-lab-a", "nm-lab-b"])(
  "固定任务 %s 只消费同号已签指令和正确账号，拒绝换权、重复和退役错序",
  (user) => {
    const f = fixture();
    f.stageNow();
    const managed = join(f.root, "managed");
    const inbox = join(managed, "dispatch", user);
    const out = join(f.selected, user);
    mkdirSync(inbox, { recursive: true });
    mkdirSync(out);
    const sid = user === "nm-lab-a" ? f.local.windowsA : f.local.windowsB;
    const state = join(managed, "policy.json");
    const read = () => desktopTask(f.root, user, sid, f.local.desktopRunner);
    writeFileSync(state, pack(f.local));
    writeFileSync(join(inbox, "stage.json"), f.task.stage);
    writeFileSync(join(inbox, "staged.json"), pack(f.origin()));
    const raw = join(inbox, "command.json");
    writeFileSync(raw, f.task.reserve);
    expect(read).toThrow();
    writeFileSync(raw, f.start);
    expect(() => desktopTask(f.root, user, "S-1-5-18", f.local.desktopRunner)).toThrow();
    expect(() => desktopTask(f.root, user, sid, digest("other"))).toThrow();
    writeFileSync(state, pack({ ...f.local, revoked: [f.op.requestHash] }));
    expect(read).toThrow();
    writeFileSync(state, pack(f.local));
    writeFileSync(join(managed, "STOP"), "stop");
    expect(read).toThrow();
    unlinkSync(join(managed, "STOP"));
    const { run, build, round } = f.op.claim;
    expect(read()).toEqual({ action: "start", run, build, round });
    writeFileSync(join(out, "progress.json"), "{}");
    expect(read).toThrow();
    mkdirSync(join(out, "client"));
    const c = f.collect();
    writeFileSync(raw, c.raw);
    writeFileSync(join(inbox, "report.json"), pack(c.reported));
    writeFileSync(join(inbox, "collected.json"), pack(c.receipt));
    expect(read).toThrow();
    const retired = join(f.selected, "retired.json");
    writeFileSync(retired, pack({ run, build, round, devices: [...c.reported.devices].reverse() }));
    expect(read).toThrow();
    writeFileSync(retired, pack({ run, build, round, devices: c.reported.devices }));
    expect(read).toThrow();
    const key = user === "nm-lab-a" ? "a" : "b";
    writeFileSync(
      join(out, "progress.json"),
      pack({ run, build, round, key, stage: key === "a" ? "revoked" : "restored", bound: digest(key) })
    );
    expect(read()).toEqual({ action: "collect", run, build, round });
    writeFileSync(join(inbox, "collected.json"), pack(f.origin()));
    expect(read).toThrow();
  }
);
it.each(["writer", "controller"] as const)("领取启动后 %s 停机，磁盘复核完成也不能交付", (who) => {
  const f = fixture();
  f.stageNow();
  const host = f.host(f.start);
  const lateStop = {
    ...host,
    refresh: (nonce: string) => {
      const reply = host.refresh(nonce);
      if (who === "controller") f.queue.stop();
      else f.ledger.stop();
      return reply;
    }
  };
  expect(() => startDesktop(lateStop, f.task, f.start, f.origin(), f.launch)).toThrow();
  expect(f.launch).not.toHaveBeenCalled();
});
it("启动结果丢失时只核对原任务，不二次执行", () => {
  const f = fixture();
  f.stageNow();
  f.launch.mockImplementationOnce(() => {
    throw new Error("reply missing");
  });
  expect(() => f.issue()).toThrow("reply missing");
  expect(f.issue()).toBe(false);
  expect(f.launch).toHaveBeenCalledTimes(1);
});
it("两端同一候选只能交付一次，读回和重试不再复制或启动", () => {
  const f = fixture();
  expect(() => f.issue()).toThrow();
  const receipt = f.stageNow();
  expect(verifyLabReceipt(f.local, "desktop", receipt, f.op).result).toBe("done");
  expect(f.stageNow()).toEqual(receipt);
  expect(() => f.issue(receipt)).toThrow();
  expect(() => f.issue(f.task.reserved)).toThrow();
  expect(() => f.issue(f.origin(digest("other")))).toThrow();
  expect(f.launch).not.toHaveBeenCalled();
  expect(f.issue()).toBe(true);
  expect(f.issue()).toBe(false);
  expect(f.launch).toHaveBeenCalledExactlyOnceWith(
    { run: f.op.claim.run, build: "windows", round: 1 },
    expect.any(Function)
  );
});
it.each(["mixed", "unused", "extra", "manifest", "link"] as const)(
  "损坏的输入 %s 不能签回执或触发启动",
  (kind) => {
    const f = fixture();
    const file = join(f.dir, "linux", win.client);
    if (kind === "mixed") writeFileSync(file, readFileSync(join(f.dir, "windows", win.client)));
    else if (kind === "unused") writeFileSync(file, "other");
    else if (kind === "extra") writeFileSync(join(f.dir, "linux", "extra.dll"), "");
    else if (kind === "manifest")
      writeFileSync(join(f.dir, "linux", "manifest.json"), '{"version":"1","version":"2"}');
    else linkSync(file, join(f.dir, "linked"));
    expect(f.stageNow).toThrow();
    expect(() => readDesktopStage(f.host(f.task.stage), f.task)).toThrow();
    expect(existsSync(join(f.selected, "stage.json"))).toBe(false);
    expect(f.launch).not.toHaveBeenCalled();
  }
);
it.each(["stop", "changed", "missing", "slot", "receipt"] as const)(
  "暂存后 %s 不能回退到旧包或启动",
  (kind) => {
    const f = fixture();
    f.stageNow();
    if (kind === "stop") f.queue.stop();
    else if (kind === "missing") unlinkSync(join(f.selected, "packages", "windows", win.setup));
    else if (kind === "changed") writeFileSync(join(f.selected, "packages", "linux", win.client), "corrupt");
    else writeFileSync(join(f.selected, kind === "slot" ? "slot.json" : "stage.json"), "{}");
    expect(() => f.issue()).toThrow();
    expect(f.launch).not.toHaveBeenCalled();
    expect(verifyWindowsBuild(join(f.dir, "windows"), f.packages.windows).actual).toBe(f.packages.windows);
  }
);
