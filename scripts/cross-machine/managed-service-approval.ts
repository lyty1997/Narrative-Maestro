/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：只在本机核准时独占建账，服务启动只复核，停用优先于新建和运行。
 */
import { closeSync, constants, fsyncSync, lstatSync, mkdirSync, openSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { checkedBytes, directory, inspect } from "../native/files.ts";
import { digest } from "../native/package.ts";
import { guard } from "./lab.ts";
import type { LabPolicy } from "./lab-admission.ts";
import { LabLedger } from "./lab-ledger.ts";
import { readSitePolicy } from "./managed-site-files.ts";
import { privateDirectory, withSiteLock } from "./managed-site-lock.ts";
import { initializeManagedWriter, writerJournal } from "./managed-writer-journal.ts";

// 均由固定程序在本机选定。核准凭据与用量目录分离，丢失任一份都不能自动重建。
// 首次登记只接受空现场。换代、替换受管程序或重建账本须另行本机维护。
export interface LocalAuthority {
  readonly config: string;
  readonly base: string;
}
export interface LocalMeasurement {
  readonly manager: string;
  readonly runner: string;
  readonly unit: string;
  readonly writerKey: string;
  readonly transfer: string;
}

function persist(folder: string) {
  const fd = openSync(folder, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

function seal(path: string, data: string, mode = 0o400) {
  writeFileSync(path, data, { flag: "wx", mode, flush: true });
  persist(dirname(path));
}

function sameSeal(path: string, expected: string) {
  const file = lstatSync(path);
  guard(
    file.isFile() && file.nlink === 1 && file.uid === process.geteuid?.() && (file.mode & 0o7777) === 0o400
  );
  guard(checkedBytes(path, 64).equals(Buffer.from(expected)));
}

function stateRoot(base: string) {
  guard(directory(dirname(base)) === dirname(base));
  const parent = lstatSync(dirname(base));
  guard(parent.uid === process.geteuid?.() && !(parent.mode & 0o022));
}

export function localStopPresent(site: LocalAuthority) {
  privateDirectory(site.config);
  return !!inspect(join(site.config, "STOPPED"));
}

// 停用不等待在途锁，不要求旧许可、私钥、业务进程或数据库仍正常。
// 先持久封住准入。即使后续无法核对用量，也不能继续运行或重置计数。
export function disableLocalWriter(site: LocalAuthority) {
  const { config, base } = site;
  if (!localStopPresent(site)) {
    try {
      mkdirSync(join(config, "STOPPED"), { mode: 0o700 });
    } catch (error) {
      if (!localStopPresent(site)) throw error;
    }
  }
  persist(config);
  guard(localStopPresent(site));
  stateRoot(base);
  if (!inspect(base)) return;
  const local = readSitePolicy(base);
  const ledger = new LabLedger(base, local.generation);
  ledger.stop();
  const status = ledger.status();
  guard(status.stopped !== null && localStopPresent(site));
  return status;
}

function authority(site: LocalAuthority, measure: (local: LabPolicy) => LocalMeasurement) {
  guard(!localStopPresent(site));
  const policy = readSitePolicy(site.config);
  guard(policy.enabled);
  const { manager, runner, unit, writerKey, transfer } = measure(policy);
  guard(manager === policy.writerManager && runner === policy.writerRunner);
  guard(writerKey === digest(policy.keys.writer + "\n"));
  guard([unit, transfer].every((s) => /^[a-f0-9]{64}$/u.test(s)));
  guard(!localStopPresent(site));
  return { policy, unit, transfer };
}

// 第一次预扣前没有上轮 journal 可供比对。把人工核实的空闲现场也纳入独立封存，
// 防止审批后登记与归档一同倒退，仍然被认为是合法的首轮。
function bind(measured: ReturnType<typeof authority>, baseline: string) {
  guard(/^[a-f0-9]{64}$/u.test(baseline));
  return { ...measured, baseline, hash: digest(JSON.stringify([measured, baseline])) };
}

// 核准和最后一次回读使用相同的现场检查。first 是控制台显示前取得的摘要，
// 不来自网络、候选或配置中的自报字段。允许检查时完全不写入。
export function inspectFirstApproval(
  site: LocalAuthority,
  measure: (local: LabPolicy) => LocalMeasurement,
  idle: () => string
) {
  stateRoot(site.base);
  guard(!inspect(site.base) && !inspect(join(site.config, "claimed")));
  const measured = authority(site, measure);
  const result = bind(measured, idle());
  guard(!localStopPresent(site));
  return result;
}

export async function sealFirstApproval(
  site: LocalAuthority,
  first: ReturnType<typeof inspectFirstApproval>,
  measure: (local: LabPolicy) => LocalMeasurement,
  idle: () => string
) {
  const { config, base } = site;
  const fresh = inspectFirstApproval(site, measure, idle);
  guard(isDeepStrictEqual(first, fresh));
  const { policy, hash, baseline } = fresh;
  const claim = join(config, "claimed");
  seal(claim, hash);
  mkdirSync(base, { mode: 0o700 });
  persist(dirname(base));
  privateDirectory(base);
  seal(join(base, "service.lock"), "", 0o600);
  seal(join(base, "initial"), baseline);
  return await withSiteLock(base, (check) => {
    const recheck = () => {
      guard(bind(authority(site, measure), baseline).hash === hash);
      sameSeal(claim, hash);
      sameSeal(join(base, "initial"), baseline);
      guard(idle() === baseline && !localStopPresent(site));
      check();
    };
    recheck();
    seal(join(base, "policy.json"), JSON.stringify(policy));
    mkdirSync(join(base, "candidates"), { mode: 0o700 });
    mkdirSync(join(base, "intake"), { mode: 0o700 });
    initializeManagedWriter(base, policy);
    const initial = new LabLedger(base, policy.generation).status();
    guard(initial.rounds === 0 && initial.batches === 0 && !initial.stopped);
    guard(writerJournal(base, policy).inventory().count === 0);
    guard(isDeepStrictEqual(readSitePolicy(base), policy));
    recheck();
    seal(join(base, "approved"), hash);
    sameSeal(join(base, "approved"), hash);
    check();
    guard(!localStopPresent(site));
    return Promise.resolve(initial);
  });
}

// 常驻期间仍按原代次回读两处独立封存。丢失、替换、局部停用均不能靠内存续办。
export function checkSeals(site: LocalAuthority, approval: ReturnType<typeof bind>) {
  const { config, base } = site;
  stateRoot(base);
  const { policy, hash, baseline } = approval;
  guard(isDeepStrictEqual(readSitePolicy(config), policy));
  guard(isDeepStrictEqual(readSitePolicy(base), policy));
  sameSeal(join(base, "initial"), baseline);
  sameSeal(join(config, "claimed"), hash);
  sameSeal(join(base, "approved"), hash);
  privateDirectory(join(base, "candidates"));
  privateDirectory(join(base, "intake"));
  guard(!localStopPresent(site));
}

// 用量只认独立建成的本机原件。不重放核准，不凭缺失的文件推断空库。
function sealedWriter(site: LocalAuthority, measure: (local: LabPolicy) => LocalMeasurement) {
  const { base } = site;
  stateRoot(base);
  const measured = authority(site, measure);
  privateDirectory(base);
  const baseline = checkedBytes(join(base, "initial"), 64).toString("utf8");
  const approval = bind(measured, baseline);
  const { policy } = approval;
  checkSeals(site, approval);
  writerJournal(base, policy).inventory();
  const status = new LabLedger(base, policy.generation).status();
  guard(!localStopPresent(site));
  return { ...approval, status };
}

export function approvedWriter(site: LocalAuthority, measure: (local: LabPolicy) => LocalMeasurement) {
  const approved = sealedWriter(site, measure);
  guard(!approved.status.stopped);
  return approved;
}

// 仅允许本轮已明确停机、尚未启动的换版恢复。管理者撤销本机许可时，封存核验仍直接拒绝。
export function stoppedWriter(site: LocalAuthority, measure: (local: LabPolicy) => LocalMeasurement) {
  const approved = sealedWriter(site, measure);
  const { status } = approved;
  guard(status.stopped === "manual" && status.activeBatch === null && status.pendingRun !== null);
  return approved;
}
