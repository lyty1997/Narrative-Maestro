/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：仅由专用写作机的固定管理程序复核本机实例、受管入口和普通执行身份。
 */
import { lstatSync, statSync } from "node:fs";
import { networkInterfaces } from "node:os";
import { dirname } from "node:path";
import { getAsset, isSea } from "node:sea";
import { CLI_SOCKET } from "@narrative-maestro/shared";
import { pairingSocket } from "../../packages/core/src/pairing/channel.ts";
import { directory, fileHash, inspect, sameFile } from "../native/files.ts";
import { digest } from "../native/package.ts";
import { installation, keysMatch } from "../remote/installation.ts";
import { keysFile } from "../remote/restrictions.ts";
import { command, manual, owner, rootText, serviceUser, suspended, type User } from "../remote/system.ts";
import { batchSocket, pins } from "./batch-policy.ts";
import { parseLabRecord, writerAddress, writerInstance } from "./dedicated.ts";
import { guard } from "./lab.ts";
import type { PendingRegistration } from "./managed-service-registry.ts";
import type { LabPolicy } from "./lab-admission.ts";

function ownedParents(path: string) {
  guard(directory(path) === path);
  for (let here = path; here !== "/"; here = dirname(here)) owner(here, true);
}

// 只核实三个身份的互斥关系，不能由此生成现场或替代安装、实例和策略检查。
export function checkDedicatedAccounts(prepare: User, service: User, transport: User, groups: string) {
  guard(prepare.name === "lyty" && prepare.uid === 1000 && prepare.dir === "/home/lyty");
  guard(
    service.name === "nm-lab-writer" &&
      service.uid === 1001 &&
      service.gid === service.uid &&
      service.shell === suspended &&
      service.dir === "/home/nm-lab-writer" &&
      groups === String(service.gid)
  );
  guard(
    transport.uid > 0 &&
      transport.uid !== prepare.uid &&
      transport.uid !== service.uid &&
      transport.gid !== service.gid &&
      prepare.gid !== service.gid
  );
}

// 只接受当前登记锁内待核对的精确中间态。普通安装、重启及空闲检查仍要求完整公钥。
export function identityInstallation(gate: string, pending?: PendingRegistration) {
  const installed = installation(gate, pending !== undefined);
  pending?.verify(installed);
  return installed;
}

// 固定程序与 runner 取自本机已安装的 SEA。沿用旧批次的 pins 只认实例、门程序和
// 固定执行器，不将旧清单的包型、版本或轮号作为本轮候选的证明。
export function installedSite(base: string) {
  guard(
    process.platform === "linux" &&
      process.arch === "x64" &&
      isSea() &&
      process.getuid?.() === 0 &&
      process.geteuid?.() === 0 &&
      process.argv.length === 2
  );
  ownedParents(base);
  ownedParents(dirname(process.execPath));
  const image = owner(process.execPath, false);
  const checkImage = () => {
    const file = owner(process.execPath, false);
    guard(
      sameFile(image, file) &&
        sameFile(image, statSync("/proc/self/exe")) &&
        image.ctimeMs === file.ctimeMs &&
        image.size === file.size
    );
  };
  checkImage();
  const manager = fileHash(process.execPath);
  const runner = digest(Buffer.from(getAsset("worker")));
  const config = parseLabRecord(new Uint8Array(getAsset("pins")), pins);
  guard(runner === config.worker);
  // 与现有短批相同的普通节点运行时。仅测量，管理进程从不装入或调用它。
  const node = "/home/nm-lab-writer/nm348-e02-ff2/node-v26.15.1-linux-x64/bin/node";
  const runtime = lstatSync(node, { bigint: true });
  guard(runtime.isFile() && runtime.nlink === 1n && fileHash(node) === config.node);

  function inspectMachine(local: LabPolicy, pending?: PendingRegistration) {
    checkImage();
    guard(directory(dirname(node)) === dirname(node));
    const current = lstatSync(node, { bigint: true });
    guard(
      current.isFile() &&
        current.nlink === 1n &&
        runtime.dev === current.dev &&
        runtime.ino === current.ino &&
        runtime.ctimeNs === current.ctimeNs &&
        runtime.size === current.size
    );
    guard(manager === local.writerManager && runner === local.writerRunner);
    guard(rootText("/etc/machine-id").trim() === writerInstance.replaceAll("-", ""));
    guard(
      Object.values(networkInterfaces()).some((addresses) =>
        addresses?.some((nic) => nic.family === "IPv4" && !nic.internal && nic.address === writerAddress)
      )
    );
    const prepare = serviceUser("lyty");
    const installed = identityInstallation(config.gate, pending);
    const { service, listener } = installed;
    guard(service.uid === local.writerUid && service.name === config.slot.linux.user);
    checkDedicatedAccounts(
      prepare,
      service,
      installed.login,
      command("/usr/bin/id", ["-G", service.name], manual)
    );
    owner(prepare.dir, true, prepare.uid);
    owner(prepare.dir + "/nm348-lab", true, prepare.uid, undefined, 0o700);
    owner("/run/user/1000", true, prepare.uid, undefined, 0o700);
    const hostKey = digest(listener.hostKey);
    guard(hostKey === config.slot.hostKey);
    return { installed, hostKey };
  }

  return {
    identity(local: LabPolicy, pending?: PendingRegistration) {
      const { installed, hostKey } = inspectMachine(local, pending);
      return {
        instance: writerInstance,
        address: writerAddress,
        service: installed.service,
        manager,
        runner,
        hostKey,
        isolated: true
      };
    },
    registration(local: LabPolicy) {
      const { installed } = inspectMachine(local);
      const { registry, login, listener } = installed;
      const keys = rootText(keysFile, login.gid, 0o640);
      guard(keysMatch(registry, keys));
      return { registry, keys, hostKey: listener.hostKey, port: listener.port };
    },
    idle() {
      // 旧批次、未结束的引擎、保留库和残留套接字一律保留，不能代作清理。
      return [
        batchSocket,
        CLI_SOCKET,
        pairingSocket,
        "/home/lyty/nm348-lab/data-run.json",
        "/run/user/1000/nm348-engine/engine.sock",
        "/run/user/1000/docker.sock"
      ].every((path) => !inspect(path));
    }
  };
}
