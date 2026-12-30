/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：仅检查已有专机和 OpenSSH 的实际配置、停用身份及公开材料，不运行外来命令。
 */
import { readdirSync } from "node:fs";
import { checkedBytes, inspect, sameFile } from "../native/files.ts";
import { sshFingerprint } from "../remote/authenticated-key.ts";
import { installation } from "../remote/installation.ts";
import {
  binary,
  command,
  freeNumber,
  manual,
  owner,
  rootText,
  serviceRunning,
  serviceUser,
  setupLock,
  suspended,
  unusedLogin
} from "../remote/system.ts";
import { writerAddress } from "./dedicated.ts";
import { guard } from "./lab.ts";
import { preparationPins, preparationSnapshot } from "./managed-linux-inspect.ts";
import {
  checkSubIds,
  checkedExpiry,
  confirmTransferKey,
  inspectTransferPolicy,
  transferUser,
  validateLoginDefaults,
  type TransferPins,
  type TransferReceipt
} from "./managed-service-transfer-policy.ts";

export const transferLock = "/run/nm348-transfer-prepare.lock";
const base = "/home/lyty/nm348-lab";
const writer = "/var/lib/nm348-writer";
export const publicFile = "transfer-164.pub";

export function transferPublic(path: string, pins: TransferPins, sealed: boolean) {
  const prior = owner(path, false, sealed ? 0 : 1000, sealed ? 0 : undefined, sealed ? 0o400 : undefined);
  const bytes = checkedBytes(path, 256);
  const current = owner(path, false, sealed ? 0 : 1000, sealed ? 0 : undefined, sealed ? 0o400 : undefined);
  guard(sameFile(prior, current) && prior.ctimeMs === current.ctimeMs);
  owner(writer, true, 0, 0, 0o711);
  const identity = writer + "/writer.pub";
  owner(identity, false, 0, 0, 0o444);
  confirmTransferKey(bytes, checkedBytes(identity, 60), pins);
  return bytes;
}

export function stagedPublic(pins: TransferPins) {
  const dir = base + "/transfer-" + pins.key.slice(0, 4);
  owner(dir, true, 1000);
  return transferPublic(dir + "/" + publicFile, pins, false);
}

function shadowDefaults() {
  for (const dir of ["/usr/sbin", "/usr/bin", "/etc", "/var", "/home"]) owner(dir, true);
  const mail = inspect("/var/mail");
  if (mail) guard(mail.isDirectory() && mail.uid === 0 && !(mail.mode & 0o002));
  for (const file of [
    "/usr/sbin/useradd",
    "/usr/sbin/userdel",
    suspended,
    "/usr/bin/getent",
    "/usr/bin/id",
    "/usr/bin/passwd",
    "/usr/bin/chage"
  ])
    owner(file, false);
  validateLoginDefaults(rootText("/etc/login.defs"));
  const hooks = "/etc/shadow-maint";
  if (inspect(hooks)) {
    owner(hooks, true);
    for (const hook of ["useradd-pre.d", "useradd-post.d", "userdel-pre.d", "userdel-post.d"]) {
      const path = hooks + "/" + hook;
      if (inspect(path)) {
        owner(path, true);
        guard(readdirSync(path).length === 0);
      }
    }
  }
  for (const prefix of ["/home/", "/var/mail/", "/var/lib/systemd/linger/", "/etc/sudoers.d/"]) {
    guard(!inspect(prefix + transferUser));
  }
}

export function inspectTransferHost(pins: TransferPins, progress: (s: string) => void) {
  guard(!inspect(setupLock));
  const { node, gate, hostKey, source, fingerprint } = pins;
  const snapshot = preparationSnapshot(preparationPins.parse({ node, gate, hostKey }), progress);
  progress("TOOLS");
  shadowDefaults();
  progress("SSH");
  const { listener, registry } = installation(gate);
  guard(
    sshFingerprint(listener.hostKey) !== fingerprint &&
      registry.devices.every((r) => r.fingerprint !== fingerprint) &&
      !registry.removed?.some((r) => r.fingerprint === fingerprint)
  );
  const scope = [
    "user=" + transferUser,
    "host=" + source,
    "addr=" + source,
    "laddr=" + writerAddress,
    "lport=" + String(listener.port)
  ];
  const policy = inspectTransferPolicy(command(binary, ["-T", "-C", scope.join(",")], manual));
  return { snapshot, policy, control: listener.control, pid: serviceRunning() };
}

function field(table: "group" | "passwd", key: string | number) {
  return command("/usr/bin/getent", [table, String(key)], manual, 2);
}
function freeRange(uid: number) {
  for (const path of ["/etc/subuid", "/etc/subgid"]) checkSubIds(rootText(path), uid);
  guard(!inspect("/run/user/" + String(uid)));
}
export function vacantTransfer(uid?: number) {
  guard(!field("passwd", transferUser) && !field("group", transferUser));
  const n = uid ?? freeNumber();
  freeRange(n);
  guard(!field("passwd", n) && !field("group", n));
  return n;
}
export function transferExpiry(binding: TransferReceipt) {
  const { uid } = binding;
  freeRange(uid);
  const state = checkedExpiry(
    {
      byName: field("passwd", transferUser),
      byNumber: field("passwd", uid),
      groupName: field("group", transferUser),
      groupNumber: field("group", uid),
      groups: command("/usr/bin/id", ["-G", transferUser], manual),
      status: command("/usr/bin/passwd", ["-S", transferUser], manual),
      expiry: command("/usr/bin/chage", ["-l", transferUser], manual)
    },
    binding
  );
  unusedLogin(serviceUser(transferUser), uid);
  return state;
}
export function disabledTransfer(binding: TransferReceipt) {
  guard(transferExpiry(binding) === "expired");
}
