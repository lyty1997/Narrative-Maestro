/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：在测试登记互斥区核实双端停止与原号归属，逐台对照产品移除计划并查回禁用归档。
 */
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { enrollment } from "../../packages/core/src/services/cli-device.ts";
import { digest } from "../native/package.ts";
import { keysMatch } from "../remote/installation.ts";
import { removalPlan } from "../remote/remove.ts";
import { completion, start, verifyCompleted, type Job } from "./batch-policy.ts";
import { writerInstance } from "./dedicated.ts";
import { guard } from "./lab.ts";
import type { VerifiedLabOperation } from "./lab-admission.ts";
import { parseHistory, referenceHash, verifyRetention } from "./removal-history.ts";
import { writerCapacity, type WriterInventory } from "./managed-writer-capacity.ts";

export interface WriterRegistration extends WriterInventory {
  readonly hostKey: string;
  readonly port: number;
  readonly pending: readonly string[];
  readonly disabled: readonly string[];
  readonly expired: number;
}

export function baseline(site: WriterRegistration) {
  return digest(JSON.stringify([site.registry, site.history?.sha256 ?? null, site.hostKey, site.port]));
}

export function writerJob(op: VerifiedLabOperation, raw: unknown): Job {
  const job = start.parse(raw);
  const { run, build, round, slot } = op.claim;
  guard(
    job.run === run &&
      job.pack.build === build &&
      job.pack.round === round &&
      job.pack.sha256 === slot.packages[build]
  );
  return job;
}

export function assertRegistration(site: WriterRegistration, op: VerifiedLabOperation) {
  guard(
    digest(site.hostKey) === op.claim.slot.hostKey &&
      Number.isSafeInteger(site.port) &&
      site.port > 0 &&
      site.port <= 65535 &&
      site.expired === 0 &&
      site.disabled.length === 0 &&
      site.pending.length === 0
  );
}

// 仅输入固定服务从当前执行器和两端停止检查中取得的证据。检查点中不写账号或设备原件。
const stopped = z.strictObject({
  job: start,
  completion,
  a: z.literal(true),
  b: z.literal(true),
  drivers: z.literal(0),
  unresolved: z.literal(0)
});
export interface WriterRetirement {
  read(): WriterRegistration;
  stopped(): unknown;
  remove(id: string, signal: AbortSignal): Promise<void>;
  disabledRows(): Promise<unknown>;
  archive(rows: ReturnType<typeof verifyRetention>, expected: string): Promise<void>;
}

export function verifyArchive(site: WriterRegistration, op: VerifiedLabOperation) {
  assertRegistration(site, op);
  guard(site.keys === "" && site.registry.devices.length === 0 && site.history?.run === op.claim.run);
  const history = parseHistory(JSON.stringify(site.history), writerInstance);
  guard(referenceHash(site.registry.removed) === referenceHash(history.rows));
  return history;
}

// 核对已封存的逐行原值，包含 PostgreSQL 的完整微秒。在移除后及最终删卷前各自执行。
export async function verifyDisabled(local: WriterRetirement, history: ReturnType<typeof parseHistory>) {
  const rows = await local.disabledRows();
  guard(isDeepStrictEqual(verifyRetention(history, rows, referenceHash(history.rows)), history.rows));
}

// 退役和删卷是两条独立指令。删卷前把本轮已移除记录、两端停止证明和原始任务再对一次。
function verifyStopped(
  local: WriterRetirement,
  op: VerifiedLabOperation,
  jobHash: string,
  linked: readonly { id: string; request: string }[]
) {
  const result = stopped.parse(local.stopped());
  const job = writerJob(op, result.job);
  guard(digest(JSON.stringify(job)) === jobHash);
  verifyCompleted(job, result.completion, linked);
  const devices = z
    .tuple([z.hash("sha256"), z.hash("sha256")])
    .parse(result.completion.bindings.map(({ proof }) => digest(op.claim.run + ":" + proof.id)));
  return { result, devices };
}

export function verifyRetired(
  local: WriterRetirement,
  op: VerifiedLabOperation,
  site: WriterRegistration,
  saved: { job: string | null; devices: readonly string[] | null }
) {
  const linked = site.registry.removed?.slice(-2).map((record) => {
    guard(record.request);
    return { id: record.deviceId, request: record.request.sha256 };
  });
  guard(linked && saved.job && saved.devices);
  guard(isDeepStrictEqual(verifyStopped(local, op, saved.job, linked).devices, saved.devices));
}

export async function retireWriter(
  local: WriterRetirement,
  op: VerifiedLabOperation,
  selection: { baseline: string; job: string },
  check: () => void,
  signal: AbortSignal
) {
  const run = op.claim.run;
  const initial = structuredClone(local.read());
  assertRegistration(initial, op);
  // 产品允许人工续办已删目标公钥的移除，自动退役只接受锁内完整的初始登记。
  guard(keysMatch(initial.registry, initial.keys));
  const added = initial.registry.devices;
  const original = { ...initial, registry: { ...initial.registry, devices: [] }, keys: "" };
  guard(added.length === 2 && baseline(original) === selection.baseline);
  writerCapacity(original, run, added);
  const linked = added.map((device) => {
    const link = enrollment(device);
    guard(
      link?.answer.data.host === op.claim.slot.writer &&
        link.answer.data.host_key === initial.hostKey &&
        link.answer.data.port === initial.port
    );
    return { id: device.deviceId, request: link.request.sha256 };
  });
  const { result, devices } = verifyStopped(local, op, selection.job, linked);

  // 移除目标仅来自锁内本机清单。每次回读都核对未处理项、旧禁用记录、公钥和申请摘要。
  let current = initial;
  const inspect = () => {
    guard(isDeepStrictEqual(stopped.parse(local.stopped()), result));
    guard(isDeepStrictEqual(local.read(), current));
    check();
  };
  for (const device of added) {
    const plan = removalPlan(current.registry, device.deviceId, current.keys);
    guard(!plan.missing.length);
    inspect();
    await local.remove(device.deviceId, signal);
    current = { ...current, registry: plan.after, keys: plan.remaining };
    inspect();
  }
  const expected = referenceHash(current.registry.removed);
  const rows = verifyRetention(initial.history, await local.disabledRows(), expected);
  guard(rows.length === (initial.history?.rows.length ?? 0) + 2);
  inspect();
  await local.archive(structuredClone(rows), expected);
  const final = structuredClone(local.read());
  const history = verifyArchive(final, op);
  guard(isDeepStrictEqual(history.rows, rows));
  current = { ...current, history };
  inspect();
  await verifyDisabled(local, history);
  inspect();
  return { devices, archive: baseline(final) };
}
