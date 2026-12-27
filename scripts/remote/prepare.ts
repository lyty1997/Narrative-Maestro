/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：确认后独占创建全新专用入口，按创建记录逆序核对和回退，绝不覆盖已有内容。
 */

import {
  chmodSync,
  chownSync,
  closeSync,
  fchmodSync,
  fchownSync,
  fstatSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  rmdirSync,
  unlinkSync,
  writeFileSync,
  type Stats
} from "node:fs";
import { dirname, join } from "node:path";
import { CLI_CONFIG, CLI_GATE, SshRegistrySchema } from "@narrative-maestro/shared";
import { checkedBytes, fileHash } from "../native/files.ts";
import { digest } from "../native/package.ts";
import { emptySite, installation, type Installation } from "./installation.ts";
import { inspectSsh, reload, type Listener } from "./openssh.ts";
import { account, keysFile, matchWriter } from "./restrictions.ts";
import {
  available,
  bootDirectory,
  command,
  fragment,
  freeNumber,
  gateDir,
  home,
  insist,
  loginUser,
  manual,
  noSharedUser,
  runtime,
  serviceUser,
  setupLock,
  SetupStop,
  suspended,
  tmpfiles,
  unusedLogin,
  type User
} from "./system.ts";

const accountFailed = "未能准备专用账号，请管理员检查本机账号管理服务。";
const repair = "回退未完全核实，请停止添加电脑。请管理员检查专用账号是否禁用、受管文件和 SSH 服务加载状态。";
const same = (a: Stats, b: Stats) => a.dev === b.dev && a.ino === b.ino && a.birthtimeMs === b.birthtimeMs;
const packageError = "登录程序与当前设置程序不匹配。请重新核对写作机安装包。";

export interface Preview {
  readonly service: User;
  readonly listener: Listener;
  readonly hash: string;
  readonly accountNumber: number;
}
function bundled(hash: string): Buffer {
  const bytes = checkedBytes(join(dirname(process.execPath), "maestro-gate"), 512 * 1024 * 1024);
  insist(digest(bytes) === hash, packageError);
  return bytes;
}
export function preview(name: string, hash: string): Preview {
  insist(emptySite(), manual);
  const service = serviceUser(name);
  const listener = inspectSsh(name, false);
  bundled(hash);
  return { service, listener, hash, accountNumber: freeNumber() };
}

export async function exclusive<T>(work: () => Promise<T>): Promise<T> {
  try {
    mkdirSync(setupLock, { mode: 0o700 });
  } catch {
    throw new SetupStop("有设置任务尚未结束，或上次意外中止。请管理员核对后重试。");
  }
  const lock = lstatSync(setupLock);
  try {
    return await work();
  } finally {
    insist(same(lock, lstatSync(setupLock)), repair);
    rmdirSync(setupLock);
  }
}

// prepare 只接受全部为空的基线，备份即各位置原来均不存在。已有安装不走写入逻辑。
// 每个回退动作只认自己创建的对象。即使某一步无法撤回，也继续收回其他部分。
class Changes {
  private readonly undo: (() => void)[] = [];
  directory(path: string, mode: number, uid = 0, gid = 0): void {
    mkdirSync(path, { mode: 0o700 });
    const created = lstatSync(path);
    this.undo.push(() => {
      insist(same(created, lstatSync(path)), repair);
      rmdirSync(path);
    });
    chownSync(path, uid, gid);
    chmodSync(path, mode);
  }
  file(path: string, bytes: Buffer | string, mode: number, gid = 0): void {
    const fd = openSync(path, "wx", 0o600);
    try {
      const created = fstatSync(fd);
      const hash = digest(bytes);
      let complete = false;
      this.undo.push(() => {
        const current = lstatSync(path);
        insist(
          current.isFile() &&
            current.nlink === 1 &&
            same(created, current) &&
            (!complete || fileHash(path) === hash),
          repair
        );
        unlinkSync(path);
      });
      writeFileSync(fd, bytes);
      complete = true;
      fchownSync(fd, 0, gid);
      fchmodSync(fd, mode);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
  }
  login(service: User, expected: number): User {
    insist(freeNumber() === expected, manual);
    command(
      "/usr/sbin/useradd",
      [
        "--system",
        "--user-group",
        "--uid",
        String(expected),
        "--no-log-init",
        "--no-create-home",
        "--home-dir",
        home,
        "-p",
        "*",
        "--shell",
        suspended,
        account
      ],
      accountFailed
    );
    const user = loginUser(suspended);
    this.undo.push(() => {
      const before = loginUser(suspended);
      insist(before.uid === user.uid && before.gid === user.gid, repair);
      command("/usr/sbin/userdel", [account], accountFailed);
      insist(available(), repair);
    });
    unusedLogin(user, expected);
    noSharedUser(service, user);
    return user;
  }
  activate(login: User): void {
    const change = (from: string, to: string): void => {
      const before = loginUser(from);
      insist(before.uid === login.uid && before.gid === login.gid, manual);
      command("/usr/sbin/usermod", ["--shell", to, account], accountFailed);
    };
    change(suspended, CLI_GATE);
    this.undo.push(() => {
      change(CLI_GATE, suspended);
    });
  }
  reverse(): boolean {
    let clean = true;
    for (const action of this.undo.reverse()) {
      try {
        action();
      } catch {
        clean = false;
      }
    }
    return clean;
  }
}

export async function prepare(plan: Preview, signal: AbortSignal): Promise<Installation> {
  return exclusive(async () => {
    const { service, listener, hash } = plan;
    insist(
      emptySite() &&
        JSON.stringify(serviceUser(service.name)) === JSON.stringify(service) &&
        inspectSsh(service.name, false).control === listener.control,
      manual
    );
    signal.throwIfAborted();
    const gate = bundled(hash);
    const changes = new Changes();
    let changedSsh = false;
    try {
      changes.directory(dirname(CLI_CONFIG), 0o755);
      changes.directory(home, 0o755);
      const login = changes.login(service, plan.accountNumber);
      changes.directory(gateDir, 0o755);
      changes.file(CLI_GATE, gate, 0o755);
      insist(fileHash(CLI_GATE) === hash, packageError);
      changes.file(keysFile, "", 0o640, login.gid);
      changes.file(tmpfiles, bootDirectory(service), 0o644);
      changes.directory(runtime, 0o2750, service.uid, login.gid);
      changedSsh = true;
      changes.file(fragment, matchWriter, 0o644);
      await reload(service.name, true, listener);
      // 先核实生效的限制，再开放固定入口。此时仍无已授权设备。
      signal.throwIfAborted();
      unusedLogin(login, plan.accountNumber);
      changes.activate(login);
      const registry = SshRegistrySchema.parse({ transportUid: login.uid, devices: [] });
      changes.file(CLI_CONFIG, JSON.stringify(registry) + "\n", 0o640, service.gid);
      const result = installation(hash);
      insist(result.listener.control === listener.control, manual);
      return result;
    } catch (cause) {
      const clean = changes.reverse();
      try {
        if (changedSsh) await reload(service.name, false, listener);
        insist(clean && emptySite() && inspectSsh(service.name, false).control === listener.control, repair);
      } catch {
        throw new SetupStop(repair);
      }
      const why = cause instanceof SetupStop ? cause.message : "写入或检查受管文件失败。";
      throw new SetupStop(why + "已回退本次改动，并核实原有 SSH 设置。");
    }
  });
}
