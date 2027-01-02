/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：普通候选按运行号独占暂存。双方核对同一候选的实测回执后才交付固定任务。
 */
import { createPublicKey, type KeyObject } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { checkedBytes, directory, inspect } from "../native/files.ts";
import { parseLabRecord } from "./dedicated.ts";
import { verifyDesktopBuilds } from "./desktop-packages.ts";
import { receivePackages, type DesktopTransfer } from "./desktop-intake.ts";
import { windowsInbox } from "./desktop-inbox.ts";
import { guard, type Owner } from "./lab.ts";
import { labClock } from "./lab-window.ts";
import {
  candidateId,
  signedLabRecord,
  signLabRecord,
  verifyLabOperation,
  verifyLabReceipt,
  type SignedLabRecord,
  type VerifiedLabOperation
} from "./lab-admission.ts";
import { takeDesktopAction } from "./lab-desktop.ts";
import { verifyDesktopReservation } from "./lab-reservation.ts";

type Take = Parameters<typeof takeDesktopAction>;
// 受管进程按本机配置提供目录和实际设备读数。这些参数不能从传送清单反序列化。
export interface DesktopManager {
  readonly base: string;
  readonly privateDir: string;
  readonly key: KeyObject;
  readonly observe: Take[4];
  readonly refresh: Take[5];
}
interface Prepared {
  readonly stage: Uint8Array;
  readonly reserve: Uint8Array;
  readonly reserved: SignedLabRecord;
}

function stageContext(host: DesktopManager, task: Prepared) {
  const { local, observed } = host.observe();
  const op = verifyLabOperation(local, task.stage);
  const reserve = verifyDesktopReservation(local, task.reserve, task.reserved, observed);
  guard(op.action === "stage" && reserve.requestHash === op.requestHash && op.claim.scenario === "workbench");
  guard(
    host.key.type === "private" &&
      host.key.asymmetricKeyType === "ed25519" &&
      createPublicKey(host.key).export({ type: "spki", format: "der" }).toString("base64url") ===
        local.keys.desktop
  );
  const candidate = candidateId(op.claim);
  const root = join(directory(join(host.base, "runs")), op.claim.run);
  return { local, op, candidate, root };
}

function checkStage(
  local: ReturnType<typeof stageContext>["local"],
  op: VerifiedLabOperation,
  role: "writer" | "desktop",
  proof: SignedLabRecord
) {
  const report = verifyLabReceipt(local, role, proof, op);
  guard(report.result === "done" && report.evidence === candidateId(op.claim));
}

// 重试只能查已完成且仍符合实测结果的原号，不得从领取记录或不完整目录补签。
export function readDesktopStage(host: DesktopManager, task: Prepared) {
  const { local, op, root } = stageContext(host, task);
  const receipt = parseLabRecord(checkedBytes(join(root, "stage.json")), signedLabRecord);
  checkStage(local, op, "desktop", receipt);
  const slot = checkedBytes(join(root, "slot.json"));
  guard(slot.equals(Buffer.from(JSON.stringify(op.claim.slot))));
  verifyDesktopBuilds(join(root, "packages"), op.claim.slot);
  return receipt;
}

export function stageDesktop(
  host: DesktopManager,
  task: Prepared,
  source: DesktopTransfer | "sealed" = windowsInbox
) {
  const clock = labClock();
  const { local, op, candidate, root } = stageContext(host, task);
  const permit = takeDesktopAction(
    host.privateDir,
    task.stage,
    task.reserve,
    task.reserved,
    host.observe,
    host.refresh,
    clock
  );
  if (!permit) return readDesktopStage(host, task);
  guard(!inspect(root));
  mkdirSync(root);
  const packages = join(root, "packages");
  // 已封存的本机夹具和传送区分别接收，缺件或失联也不能退回另一种来源。
  let release: (() => void) | undefined;
  if (source === "sealed")
    verifyDesktopBuilds(directory(join(host.base, "incoming", candidate)), op.claim.slot, packages);
  else release = receivePackages(host.base, op.claim.run, packages, source);
  verifyDesktopBuilds(packages, op.claim.slot);
  permit(() => {
    verifyDesktopBuilds(packages, op.claim.slot);
    release?.();
  });
  const write = (name: string, value: unknown) => {
    writeFileSync(join(root, name), JSON.stringify(value), { flag: "wx", flush: true });
  };
  write("slot.json", op.claim.slot);
  const proof = signLabRecord(
    "desktop",
    {
      run: op.claim.run,
      campaign: local.campaign,
      generation: local.generation,
      request: op.requestHash,
      action: "stage",
      command: op.commandHash,
      result: "done",
      evidence: candidate
    },
    host.key
  );
  checkStage(local, op, "desktop", proof);
  write("stage.json", proof);
  permit(() => readDesktopStage(host, task));
  return proof;
}

export type DesktopStart = Readonly<Pick<Owner, "run" | "build" | "round">>;

// 启动前先查双方落盘结果与本机两种包，再实时核对本阶段，丢应答不发起第二次启动。
export function startDesktop(
  host: DesktopManager,
  task: Prepared,
  start: Uint8Array,
  writerStage: SignedLabRecord,
  launch: (job: DesktopStart, recheck: () => void) => void
) {
  const clock = labClock();
  const { local, op } = stageContext(host, task);
  const command = verifyLabOperation(local, start);
  guard(command.action === "start" && command.requestHash === op.requestHash);
  checkStage(local, op, "writer", writerStage);
  readDesktopStage(host, task);
  const permit = takeDesktopAction(
    host.privateDir,
    start,
    task.reserve,
    task.reserved,
    host.observe,
    host.refresh,
    clock
  );
  if (!permit) return false;
  const recheck = () => {
    permit(() => readDesktopStage(host, task));
  };
  recheck();
  const { run, build, round } = op.claim;
  launch(Object.freeze({ run, build, round }), recheck);
  return true;
}
