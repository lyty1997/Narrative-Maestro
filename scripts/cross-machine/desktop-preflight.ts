/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：受管桌面只读预检。每个挑战只对本轮 check 生效，不代替预扣、选版或启动。
 */
import { randomBytes, type KeyObject } from "node:crypto";
import { digest } from "../native/package.ts";
import { guard } from "./lab.ts";
import {
  signedLabRecord,
  signLabRecord,
  verifyLabOperation,
  verifyLabReceipt,
  type LabPolicy
} from "./lab-admission.ts";
import { wireBudget } from "./managed-service-wire-io.ts";
import { whileActive } from "./managed-service-pipe-io.ts";
import type { ManagedTasks } from "./managed-dispatch.ts";
import { parseLabRecord } from "./dedicated.ts";
import { entryEvidence } from "./managed-service-entry-envelope.ts";
import { decodeWire, encodeWire, wireRequest } from "./managed-service-wire-format.ts";

interface Readiness {
  instance: string;
  manager: string;
  runner: string;
  windowsA: string;
  windowsB: string;
  permissions: boolean;
  stopped: boolean;
  clean: boolean;
}
function expectReady(local: LabPolicy, raw: Uint8Array, nonce: string) {
  const op = verifyLabOperation(local, raw);
  guard(op.action === "check" && op.claim.scenario === "workbench" && /^[0-9a-f]{64}$/u.test(nonce));
  const expected: Readiness = {
    instance: op.claim.slot.windows.instance,
    manager: local.desktopManager,
    runner: local.desktopRunner,
    windowsA: local.windowsA,
    windowsB: local.windowsB,
    permissions: true,
    stopped: false,
    clean: true
  };
  const evidence = digest(
    JSON.stringify(["nm348/desktop-preflight/v1", op.commandHash, nonce, expected, "idle-a", "idle-b"])
  );
  return { op, expected, evidence };
}
export function desktopPreflight(
  host: { key: KeyObject; policy(): LabPolicy; observe(): Readiness; tasks: Pick<ManagedTasks, "idle"> },
  raw: Uint8Array,
  nonce: string
) {
  const local = host.policy();
  const { op, expected, evidence } = expectReady(local, raw, nonce);
  function check() {
    const now = host.observe();
    for (const key of Object.keys(expected) as (keyof Readiness)[]) guard(now[key] === expected[key]);
  }
  check();
  for (const user of ["nm-lab-a", "nm-lab-b"] as const) guard(host.tasks.idle(user) === true);
  check();
  const proof = signLabRecord(
    "desktop",
    {
      run: op.claim.run,
      campaign: local.campaign,
      generation: local.generation,
      request: op.requestHash,
      command: op.commandHash,
      action: "check",
      result: "done",
      evidence
    },
    host.key
  );
  const refreshed = host.policy();
  guard(expectReady(refreshed, raw, nonce).evidence === evidence);
  verifyLabReceipt(refreshed, "desktop", proof, op);
  return proof;
}

export type DesktopProbe = (signal: AbortSignal, raw: Uint8Array, nonce: string) => Promise<unknown>;
// 预检只使用既有 check 帧。传送层只能取得固定运行号，不接收文件名或可执行命令。
export function frameProbe(
  policy: () => LabPolicy,
  exchange: (signal: AbortSignal, run: string, frame: Buffer) => Promise<Buffer>
): DesktopProbe {
  return async (signal, raw, nonce) => {
    signal.throwIfAborted();
    const { op } = expectReady(policy(), raw, nonce);
    const frame = encodeWire({ op: "check", raw: parseLabRecord(raw, entryEvidence), nonce });
    const response = await exchange(signal, op.claim.run, frame);
    signal.throwIfAborted();
    return decodeWire(response, signedLabRecord);
  };
}
export function preflightReply(host: Parameters<typeof desktopPreflight>[0], run: string, frame: Buffer) {
  const request = decodeWire(frame, wireRequest);
  guard(request.op === "check");
  const raw = Buffer.from(JSON.stringify(request.raw));
  guard(expectReady(host.policy(), raw, request.nonce).op.claim.run === run);
  return encodeWire(desktopPreflight(host, raw, request.nonce));
}
export async function checkDesktop(
  policy: () => LabPolicy,
  check: Uint8Array,
  signal: AbortSignal,
  send: DesktopProbe
) {
  const timer = wireBudget(signal).normal;
  const nonce = randomBytes(32).toString("hex");
  const target = expectReady(policy(), check, nonce);
  timer.check();
  const response = await whileActive(timer.signal, send(timer.signal, Buffer.from(check), nonce));
  const local = policy();
  const { op, evidence } = expectReady(local, check, nonce);
  const receipt = verifyLabReceipt(local, "desktop", signedLabRecord.parse(response), op);
  guard(target.evidence === evidence && receipt.result === "done" && receipt.evidence === evidence);
  timer.check();
}
