/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：预览后独占更新登记，新目录通过自检才切换，清理时按清单保留用户改动。
 */

import { transaction } from "./cache.ts";
import { clearRetired, migrationState } from "./delegation.ts";
import { ReminderIndex } from "./reminder-index.ts";
import type { CommitHosts } from "./mcp-hosts.ts";
import { versionInUse } from "./version-use.ts";
import { changeSkill, type SkillChange } from "./skill-files.ts";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  closeSync,
  fstatSync,
  fsyncSync,
  mkdirSync,
  openSync,
  renameSync,
  rmdirSync,
  unlinkSync,
  writeFileSync
} from "node:fs";
import { basename, dirname, join } from "node:path";
import {
  client,
  digest,
  compareVersion,
  encode,
  releaseFiles,
  sameClient,
  installPath,
  receipt,
  windowsReminder,
  windowsUse,
  type Entry,
  type Manifest,
  type Registration
} from "./package.ts";
import {
  checkedBytes,
  directory,
  fileHash,
  inspect,
  localPath,
  readRegistration,
  sameFile,
  verifyFiles
} from "./files.ts";

interface Plan {
  reviewedOperations?: readonly string[];
  skills?: readonly SkillChange[];
  hosts?: CommitHosts;
  root: string;
  prior: Registration | undefined;
  next: Registration | undefined;
}

export function migrationPreview(row: Registration) {
  verifyFiles(dirname(row.path), row.package);
  return transaction(row, (local) => migrationState(row, local), false) ?? { sessions: 0, operations: [] };
}

export class UnresolvedOperations extends Error {}

// 旧进程在同一索引事务内核对登记再保留操作号。切换和最后一次检查不可留出插入窗口。
// 登记文件替换是提交点，之后索引只读事务关闭失败也不能删除新程序或回滚宿主配置。
export function commitUpgrade(job: Plan, publish: () => void): void {
  const { prior, next } = job;
  if (!prior || !next || prior.path === next.path) {
    publish();
    return;
  }
  verifyFiles(dirname(prior.path), prior.package);
  const state = { published: false };
  try {
    transaction(prior, (local) => {
      const reviewed = new Set(job.reviewedOperations);
      if (migrationState(prior, local).operations.some((id) => !reviewed.has(id)))
        throw new UnresolvedOperations();
      publish();
      state.published = true;
    });
  } catch (cause) {
    if (!state.published) throw cause;
    console.error("程序已切换，原操作索引关闭未核实。请在原网页核对回执，勿重投。");
  }
  if (process.platform === "win32" && prior.entry.target?.kind === "ssh") {
    try {
      new ReminderIndex().retireInstallation(prior);
    } catch {
      console.error("程序已切换，旧版提醒清理未核实。请在原网页核对授权。");
    }
  }
}

export function plan(
  selected: string,
  release: Manifest,
  prior: Registration | undefined,
  entry: Entry | undefined
): Plan {
  localPath(selected);
  const parent = directory(dirname(selected));
  const root = inspect(selected) ? directory(selected) : join(parent, basename(selected));
  if (!entry && !prior) throw new Error("没有可移除的登记");
  if (prior && entry) {
    if (compareVersion(release.version, prior.package.version) < 0) throw new Error("不能回退版本");
    if (
      release.version === prior.package.version &&
      JSON.stringify(prior.package) !== JSON.stringify(release)
    )
      throw new Error("同版清单冲突");
  }
  const next: Registration | undefined = entry
    ? { path: installPath(root, release.version), package: release, entry }
    : undefined;
  // 原入口选择另一台电脑时沿用本机 Skill，变更目标无需重写说明。
  if (
    next &&
    prior?.skill_sha256 &&
    prior.path === next.path &&
    prior.entry.entry_id === next.entry.entry_id &&
    prior.entry.assistant === next.entry.assistant
  )
    next.skill_sha256 = prior.skill_sha256;
  if (next && prior?.skill_copies && prior.path === next.path && prior.entry.entry_id === next.entry.entry_id)
    next.skill_copies = prior.skill_copies;
  if (next && prior?.mcp_hosts) next.mcp_hosts = prior.mcp_hosts;
  return { root, prior, next };
}

function unchanged({ root, prior }: Plan): boolean {
  directory(root);
  const row = readRegistration(root);
  return row && prior ? encode(row) === encode(prior) : row === prior;
}

function leave(): void {
  console.error("已保留有改动或正在使用的文件，请在本机核对。");
}

function removeVersion(row: Registration, names: readonly string[] = releaseFiles(row.package)): void {
  const dir = dirname(row.path);
  if (!inspect(dir)) return;
  for (const name of names) {
    const path = join(dir, name);
    try {
      directory(dir);
      const before = inspect(path);
      if (!before) continue;
      if (row.package.files[name] !== fileHash(path) || !sameFile(before, inspect(path))) leave();
      else unlinkSync(path);
    } catch {
      leave();
      // Windows 上旧进程可能仍在服务其他委托。主程序在清单中排第一，
      // 被占用时保留同版存储和提醒组件，避免留下仍在运行却无法核对的半套程序。
      if (name === client) return;
    }
  }
  try {
    directory(dir);
    rmdirSync(dir); // 只移除空目录，用户文件留在原地。
  } catch {
    leave();
  }
}

function selfCheck(row: Registration): void {
  verifyFiles(dirname(row.path), row.package);
  const actual = execFileSync(row.path, ["--version"], {
    cwd: dirname(row.path),
    timeout: 15000,
    maxBuffer: 4096,
    encoding: "utf8",
    windowsHide: true,
    stdio: ["ignore", "pipe", "pipe"],
    env: {
      NODE_ENV: "production",
      ...(process.platform === "win32" ? { SystemRoot: process.env["SystemRoot"] } : {})
    }
  });
  if (actual.trimEnd() !== "Narrative Maestro " + row.package.version + " v2")
    throw new Error("新版本自检失败");
}

// 独占创建成功后写入仍可能因配额失败。只撤销原文件、且内容仍是本次写入的前缀。
export function stageFile(path: string, bytes: Buffer, mode: number): void {
  const fd = openSync(path, "wx", mode);
  const initial = fstatSync(fd);
  try {
    try {
      writeFileSync(fd, bytes);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
  } catch (cause) {
    try {
      const actual = checkedBytes(path, bytes.length);
      if (sameFile(initial, inspect(path)) && actual.equals(bytes.subarray(0, actual.length)))
        unlinkSync(path);
      else leave();
    } catch {
      leave();
    }
    throw cause;
  }
}

function replaceRegistration(job: Plan, next: Registration): void {
  const temp = join(job.root, ".maestro-" + randomUUID());
  const file = openSync(temp, "wx", 0o600);
  const initial = fstatSync(file);
  try {
    try {
      writeFileSync(file, encode(next));
      fsyncSync(file);
    } finally {
      closeSync(file);
    }
    if (!sameFile(initial, inspect(temp)) || !unchanged(job)) throw new Error("预览后的登记已变化");
    commitUpgrade(job, () => {
      if (!sameFile(initial, inspect(temp)) || !unchanged(job)) throw new Error("登记已变化");
      renameSync(temp, join(job.root, receipt));
    });
  } catch (cause) {
    if (sameFile(initial, inspect(temp))) unlinkSync(temp);
    throw cause;
  }
}

function register(job: Plan, skill?: SkillChange): void {
  if (
    skill &&
    ((skill.prior && skill.prior !== job.prior) ||
      (skill.next && (!job.next || !sameClient(skill.next, job.next))))
  )
    throw new Error("技能入口与预览不符");
  const commit = () => {
    if (!unchanged(job)) throw new Error("预览后的登记已变化");
    if (job.next) replaceRegistration(job, skill?.next ?? job.next);
    else unlinkSync(join(job.root, receipt));
  };
  const publish = () => {
    // 每一层只在内层全部发布后清理备份。后一项或登记失败时反向恢复全部原件。
    const changes = job.skills ?? (skill ? [skill] : []);
    const publishAt = (i: number): void => {
      const piece = changes[i];
      if (piece)
        changeSkill(piece, stageFile, () => {
          publishAt(i + 1);
        });
      else commit();
    };
    publishAt(0);
  };
  if (job.hosts) job.hosts(stageFile, publish);
  else publish();
}

function install(job: Plan, next: Registration, source: string, skill?: SkillChange): void {
  const dir = dirname(next.path);
  const staged: string[] = [];
  const fresh = job.prior?.path !== next.path;
  if (fresh) mkdirSync(dir, { mode: 0o700 });
  try {
    if (fresh) {
      for (const name of releaseFiles(next.package)) {
        const bytes = checkedBytes(join(source, name), 512 * 1024 * 1024);
        if (digest(bytes) !== next.package.files[name]) throw new Error("安装包在预览后发生变化");
        directory(dir);
        stageFile(join(dir, name), bytes, name === client ? 0o700 : 0o600);
        staged.push(name);
      }
    }
    selfCheck(next);
    verifyFiles(dir, next.package);
    register(job, skill);
  } catch (cause) {
    if (fresh) removeVersion(next, staged);
    throw new Error("新版本未启用", { cause });
  }
}

export function apply(job: Plan, source: string, skill?: SkillChange): void {
  const { root, prior, next } = job;
  directory(dirname(root));
  if (!inspect(root) && !prior) mkdirSync(root, { mode: 0o700 });
  directory(root);
  const lock = join(root, ".maestro-install");
  const fd = openSync(lock, "wx", 0o600);
  const info = fstatSync(fd);
  closeSync(fd);
  try {
    if (!unchanged(job)) throw new Error("登记已变化");
    if (next) install(job, next, source, skill);
    else if (prior) register(job, skill);
    if (prior && JSON.stringify(prior.entry) !== JSON.stringify(next?.entry)) {
      try {
        clearRetired(prior, true);
      } catch {
        console.error("原委托的系统凭据清理未核实。请在网页收回原授权，并检查系统安全存储。");
      }
    }
    if (prior && prior.path !== next?.path) {
      // 最早带有提醒的包还没有占用文件，无法排除后台仍需要同版的本机组件。
      const files = prior.package.files;
      if (Object.hasOwn(files, windowsUse) ? versionInUse(prior) : Object.hasOwn(files, windowsReminder))
        console.error("无法确认原程序已退出，已保留旧版本目录。请在协作和提醒都结束后核对。");
      else removeVersion(prior);
    }
  } finally {
    if (sameFile(info, inspect(lock))) unlinkSync(lock);
  }
}
