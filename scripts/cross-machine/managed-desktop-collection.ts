/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：Windows 只核销本轮两个设备。双方停妥、写作机已归档及清卷后才能发起一次官方卸载。
 */
import { readdirSync, rmdirSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { z } from "zod";
import { digest, packageFor } from "../native/package.ts";
import { checkedBytes, directory, inspect, sameFile } from "../native/files.ts";
import { builds, guard, owner } from "./lab.ts";
import { parseLabRecord } from "./dedicated.ts";
import { keepDesktop, readRetained } from "./desktop-retained.ts";
import {
  signedLabRecord,
  signLabRecord,
  verifyLabOperation,
  verifyLabReceipt,
  type SignedLabRecord
} from "./lab-admission.ts";
import { cleanupHash, writerReport, verifiedCleanup, type CleanupEvidence } from "./lab-soak.ts";
import { openLabStore } from "./lab-storage.ts";
import { readDesktopStage, type DesktopManager, type DesktopStart } from "./managed-desktop.ts";
import { verifyDesktopProgress } from "./desktop-progress.ts";

const sha = z.hash("sha256");
const devices = z.tuple([sha, sha]).refine(([a, b]) => a !== b);
const identity = owner.pick({ run: true, build: true, round: true });
const result = identity.extend({
  devices,
  a: z.literal("revoked"),
  b: z.literal("restored"),
  drivers: z.literal(0),
  unresolved: z.literal(0)
});
const cleanup = identity.extend({
  devices,
  uninstalled: z.literal(2),
  tasks: z.literal(0),
  drivers: z.literal(0),
  remaining: z.literal(0),
  unresolved: z.literal(0)
});
type CollectInput = Parameters<typeof readDesktopStage>[1] & {
  start: Uint8Array;
  retire: Uint8Array;
  retired: SignedLabRecord;
  collect: Uint8Array;
  writer: CleanupEvidence["writer"];
};

// 这些是固定管理程序读取的本机状态，禁止由对端清单或候选代填。
// uninstall 仅启动并回读两个账号的 windows-clean，不允许其删除受管暂存区。
export interface DesktopCleanup {
  stopped(job: DesktopStart): unknown;
  uninstall(job: DesktopStart, recheck: () => void): Promise<void>;
  result(job: DesktopStart): unknown;
}

export async function collectDesktop(host: DesktopManager, task: CollectInput, agent: DesktopCleanup) {
  const { local } = host.observe();
  const op = verifyLabOperation(local, task.collect);
  const retirement = verifyLabOperation(local, task.retire);
  const stage = verifyLabOperation(local, task.stage);
  const start = verifyLabOperation(local, task.start);
  guard(
    op.action === "collect" &&
      op.claim.scenario === "workbench" &&
      retirement.action === "retire" &&
      stage.action === "stage" &&
      start.action === "start"
  );
  for (const match of [retirement, stage, start]) guard(match.requestHash === op.requestHash);
  const { run, build, round } = op.claim;
  const job = Object.freeze({ run, build, round });
  const written = verifyLabReceipt(local, "writer", task.writer.receipt, op);
  const retired = verifyLabReceipt(local, "writer", task.retired, retirement);
  const report = writerReport.parse(task.writer.report);
  guard(written.result === "done" && written.evidence === cleanupHash("writer", report));
  guard(retired.result === "done" && retired.evidence === digest(JSON.stringify(report.devices)));
  const root = join(directory(join(host.base, "runs")), run);
  const receipt = join(directory(join(host.privateDir, "lab-desktop")), run + ".collected");
  const intent = join(directory(join(host.privateDir, "lab-desktop")), run + ".collecting");
  const assertLocal = (mode: "inspect" | "take" | "held" = "held") => {
    const transfer = join(host.base, "transfer");
    if (inspect(transfer) || host.base.toLowerCase() === String.raw`c:\programdata\narrativemaestrolab`) {
      const inbox = directory(join(directory(transfer), "inbox"));
      guard(readdirSync(inbox).length === 0);
    }
    const { local: policy, observed } = host.observe();
    guard(verifyLabOperation(policy, task.collect).commandHash === op.commandHash);
    guard(Object.is(observed.stopped, false));
    guard(observed.windowsA === policy.windowsA && observed.windowsB === policy.windowsB);
    guard(
      observed.manager === policy.desktopManager &&
        observed.runner === policy.desktopRunner &&
        observed.pack === op.claim.slot.packages[build]
    );
    openLabStore(
      host.privateDir,
      "desktop"
    )((db) => {
      const setting = db.prepare("SELECT campaign,generation FROM policy WHERE id=1").get();
      guard(setting?.["campaign"] === policy.campaign && setting["generation"] === policy.generation);
      const row = db.prepare("SELECT request,stage,start,collect FROM claims WHERE run=?").get(run);
      guard(
        row?.["request"] === op.requestHash &&
          row["stage"] === stage.commandHash &&
          row["start"] === start.commandHash
      );
      if (mode === "take") {
        // 在现有 BEGIN IMMEDIATE 内只允许从未领取到已领取。事务提交后才会写文件和卸载。
        guard(row["collect"] === null);
        guard(
          db.prepare("UPDATE claims SET collect=? WHERE run=? AND collect IS NULL").run(op.commandHash, run)
            .changes === 1
        );
      } else {
        guard(row["collect"] === op.commandHash || (mode === "inspect" && row["collect"] === null));
      }
    });
  };
  const proof = {
    devices: report.devices,
    stopped: true,
    remaining: 0,
    unresolved: 0,
    a: "revoked",
    b: "restored",
    uninstalled: 2
  };
  // 领取意图须与回执共存，目录已经移除也不能用旧回执补全丢失的记录。
  const assertIntent = () => {
    guard(checkedBytes(intent, 64).equals(Buffer.from(op.commandHash)));
  };
  const retiredFile = join(root, "retired.json");
  const retirementBytes = Buffer.from(JSON.stringify({ ...job, devices: report.devices }));
  const assertRetirement = () => {
    assertIntent();
    guard(checkedBytes(retiredFile, retirementBytes.length).equals(retirementBytes));
  };
  const check = () => {
    const stored = parseLabRecord(checkedBytes(receipt), signedLabRecord);
    const desktop = { report: proof, receipt: stored };
    verifiedCleanup(host.observe().local, task.collect, { writer: task.writer, desktop });
    assertIntent();
    return desktop;
  };
  const assertClientsRemoved = () => {
    const state = cleanup.parse(agent.result(job));
    guard(
      state.run === run &&
        state.round === round &&
        state.build === build &&
        state.devices.every((d, i) => d === report.devices[i])
    );
    assertLocal();
  };
  const assertRemoved = () => {
    assertClientsRemoved();
    guard(!inspect(root));
    assertIntent();
  };
  assertLocal("inspect");
  if (inspect(receipt)) {
    assertRemoved();
    return check();
  }
  // 已写意图且缺少已核实终态时只保留现场。不能分用户重发，也不凭目录消失补签。
  guard(!inspect(intent) && !inspect(retiredFile));
  readDesktopStage(host, task);
  const ready = (mode: "take" | "held" = "held") => {
    const stopped = result.parse(agent.stopped(job));
    guard(
      stopped.run === run &&
        stopped.build === build &&
        stopped.round === round &&
        stopped.devices.every((d, i) => d === report.devices[i])
    );
    for (const key of ["a", "b"] as const) {
      const dir = directory(join(root, "nm-lab-" + key));
      verifyDesktopProgress(dir, job, key, report.devices[key === "a" ? 0 : 1]);
    }
    assertLocal(mode);
  };
  ready("take");
  writeFileSync(intent, op.commandHash, { flag: "wx", flush: true });
  ready();
  assertIntent();
  guard(directory(root) === root);
  writeFileSync(retiredFile, retirementBytes, {
    flag: "wx",
    flush: true
  });
  ready();
  assertRetirement();
  await agent.uninstall(job, () => {
    // 甲的卸载可能已启动。此时逐次查回原领取与退役证明，不能再要求双任务均空闲。
    assertLocal();
    assertRetirement();
  });
  assertClientsRemoved();
  readDesktopStage(host, task);
  ready();
  assertRetirement();
  // 白名单检查全部成功后才删除第一个文件，遇到其它文件保留原现场。
  const clear = planRunCleanup(root);
  assertClientsRemoved();
  ready();
  assertRetirement();
  keepDesktop(host.privateDir, host.observe().local, task.stage, join(root, "packages"));
  assertClientsRemoved();
  ready();
  assertRetirement();
  clear();
  assertRemoved();
  guard(readRetained(host.privateDir, host.observe().local).equals(task.stage));
  const signed = signLabRecord(
    "desktop",
    {
      run,
      campaign: local.campaign,
      generation: local.generation,
      request: op.requestHash,
      command: op.commandHash,
      action: "collect",
      result: "done",
      evidence: cleanupHash("desktop", proof)
    },
    host.key
  );
  verifiedCleanup(host.observe().local, task.collect, {
    writer: task.writer,
    desktop: { report: proof, receipt: signed }
  });
  assertRemoved();
  writeFileSync(receipt, JSON.stringify(signed), { flag: "wx", flush: true });
  assertRemoved();
  return check();
}

// 本轮的包已按清单验过。这里只接受本轮的终态记录、公开证书及已核对的包。
// 对文件名、目录和文件身份逐个回读，不递归清空未知内容。
function planRunCleanup(root: string) {
  const win = packageFor("win32");
  const files: (() => void)[] = [];
  const folders: string[] = [];
  const folder = (dir: string, names: string[], children: string[] = []) => {
    guard(directory(dir) === dir);
    const items = readdirSync(dir);
    guard(
      items.length === names.length + children.length &&
        [...names, ...children].every((n) => items.includes(n))
    );
    for (const name of names) {
      const path = join(dir, name);
      const prior = inspect(path);
      guard(prior && sameFile(prior, prior));
      files.push(() => {
        guard(directory(dirname(path)) === dir && sameFile(prior, inspect(path)));
        unlinkSync(path);
      });
    }
    folders.push(dir);
  };
  const packages = join(root, "packages");
  for (const build of builds) {
    const dir = directory(join(packages, build));
    const manifest = parseLabRecord(checkedBytes(join(dir, "manifest.json")), win.manifest);
    folder(dir, [win.setup, "manifest.json", ...Object.keys(manifest.files)]);
  }
  folder(packages, [], [...builds]);
  const users = ["nm-lab-a", "nm-lab-b"];
  for (const name of users) folder(join(root, name), ["progress.json", "client.pem"]);
  folder(
    root,
    ["slot.json", "stage.json", "retired.json", "verifier-ms", "server.pem"],
    ["packages", ...users]
  );
  return () => {
    for (const remove of files) remove();
    for (const dir of folders) rmdirSync(directory(dir));
  };
}
