/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：为 168 固定任务复核只读启动材料，只派发已有业务或本轮退役后的卸载。
 */
import { readdirSync } from "node:fs";
import { join } from "node:path";
import { checkedBytes, directory, fileHash, inspect } from "../native/files.ts";
import { digest } from "../native/package.ts";
import { parseLabRecord } from "./dedicated.ts";
import { guard } from "./lab.ts";
import {
  candidateId,
  labPolicy,
  signedLabRecord,
  verifyLabOperation,
  verifyLabReceipt
} from "./lab-admission.ts";
import { cleanupHash, writerReport } from "./lab-soak.ts";
import { verifyDesktopProgress } from "./desktop-progress.ts";

// 与固定宿主 LabWorker.cs 的排序、分隔符、深度和文件总量限制相同。只测量固定执行器，不混入普通候选。
export function desktopRuntimeHash(root: string) {
  const names: string[] = [];
  let size = 0;
  function visit(relative: string, depth: number) {
    guard(depth <= 24);
    for (const name of readdirSync(directory(join(root, relative)))) {
      const part = relative ? relative + "/" + name : name;
      const info = inspect(join(root, part));
      guard(info && !info.isSymbolicLink());
      if (info.isDirectory()) visit(part, depth + 1);
      else {
        size += info.size;
        guard(info.isFile() && info.nlink === 1 && size <= 512 * 1024 * 1024 && names.length < 4096);
        names.push(part);
      }
    }
  }
  visit("", 0);
  guard(names.includes("node.exe") && names.includes("windows-task.mjs"));
  return digest(
    names
      .sort()
      .map((n) => n + "\0" + fileHash(join(root, n)) + "\n")
      .join("")
  );
}

// 固定管理程序完成实时复核和唯一领取以后，任务只读本机派发目录。签名材料不从任务参数、环境或用户工作目录获取。
export function desktopTask(base: string, user: string, sid: string, runner: string) {
  guard(user === "nm-lab-a" || user === "nm-lab-b");
  const managed = directory(join(base, "managed"));
  const dispatch = directory(join(managed, "dispatch", user));
  const read = (name: string) => checkedBytes(join(dispatch, name));
  const signed = (name: string) => parseLabRecord(read(name), signedLabRecord);
  const local = parseLabRecord(checkedBytes(join(managed, "policy.json")), labPolicy);
  guard(local.desktopRunner === runner && local.enabled && !inspect(join(managed, "STOP")));
  guard(sid === (user === "nm-lab-a" ? local.windowsA : local.windowsB));
  const op = verifyLabOperation(local, read("command.json"));
  const stage = verifyLabOperation(local, read("stage.json"));
  const { run, build, round, slot } = op.claim;
  guard(
    op.claim.scenario === "workbench" && stage.action === "stage" && stage.requestHash === op.requestHash
  );
  const root = directory(join(base, "runs", run));
  guard(checkedBytes(join(root, "slot.json")).equals(Buffer.from(JSON.stringify(slot))));
  const staged = parseLabRecord(checkedBytes(join(root, "stage.json")), signedLabRecord);
  const checked = verifyLabReceipt(local, "desktop", staged, stage);
  guard(checked.result === "done" && checked.evidence === candidateId(op.claim));
  const dir = directory(join(root, user));
  if (op.action === "start") {
    const proof = verifyLabReceipt(local, "writer", signed("staged.json"), stage);
    guard(proof.result === "done" && proof.evidence === checked.evidence);
    guard(
      !inspect(join(root, "retired.json")) &&
        !inspect(join(dir, "progress.json")) &&
        !inspect(join(dir, "client"))
    );
    return { action: "start", run, build, round } as const;
  }
  guard(op.action === "collect");
  const report = parseLabRecord(read("report.json"), writerReport);
  const collected = verifyLabReceipt(local, "writer", signed("collected.json"), op);
  guard(collected.result === "done" && collected.evidence === cleanupHash("writer", report));
  const devices = report.devices;
  guard(
    checkedBytes(join(root, "retired.json")).equals(
      Buffer.from(JSON.stringify({ run, build, round, devices }))
    )
  );
  const key = user === "nm-lab-a" ? "a" : "b";
  verifyDesktopProgress(dir, { run, build, round }, key, devices[key === "a" ? 0 : 1]);
  directory(join(dir, "client"));
  return { action: "collect", run, build, round } as const;
}
