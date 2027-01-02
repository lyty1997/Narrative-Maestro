/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：在专用来宾本机只读核实准备身份、既有登记和容量，不连接或接管登记进程。
 */
import { networkInterfaces } from "node:os";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { CLI_SOCKET } from "@narrative-maestro/shared";
import { pairingSocket } from "../../packages/core/src/pairing/channel.ts";
import { checkedBytes, fileHash, inspect } from "../native/files.ts";
import { digest } from "../native/package.ts";
import { installation } from "../remote/installation.ts";
import { keysFile } from "../remote/restrictions.ts";
import { command, manual, owner, rootText, serviceUser } from "../remote/system.ts";
import { batchSocket } from "./batch-policy.ts";
import { writerAddress, writerInstance } from "./dedicated.ts";
import { guard } from "./lab.ts";
import { checkDedicatedAccounts } from "./managed-site-linux.ts";
import { writerCapacity, type WriterInventory } from "./managed-writer-capacity.ts";
import { measuredWriterCapacity } from "./managed-writer-space.ts";
import { historyRoot as data } from "./managed-writer-volume.ts";
import { parseHistory } from "./removal-history.ts";

const hash = z.hash("sha256");
export const preparationPins = z.strictObject({ node: hash, gate: hash, hostKey: hash });
type Pins = z.infer<typeof preparationPins>;
const node = "/home/nm-lab-writer/nm348-e02-ff2/node-v26.15.1-linux-x64/bin/node";

function readArchive() {
  const path = data + "/disabled-devices.json";
  if (!inspect(path)) return undefined;
  const prior = owner(path, false, 1000, undefined, 0o600);
  const bytes = checkedBytes(path, 2 * 1024 * 1024);
  const after = owner(path, false, 1000, undefined, 0o600);
  guard(prior.dev === after.dev && prior.ino === after.ino && prior.ctimeMs === after.ctimeMs);
  return parseHistory(
    new TextDecoder("utf8", { fatal: true, ignoreBOM: true }).decode(bytes),
    writerInstance
  );
}

export function idleInventory(site: WriterInventory, registrar: boolean, measure = writerCapacity) {
  // 容量预演使用等长占位，不能将其登记为运行号。
  const placeholder = (site.history?.run === "0".repeat(24) ? "1" : "0").repeat(24);
  const capacity = measure(site, placeholder);
  return {
    registrar,
    removed: site.registry.removed?.length ?? 0,
    capacity,
    checkpoint: digest(JSON.stringify([site.registry, site.history?.sha256 ?? null]))
  };
}

export function preparationSnapshot(config: Pins, progress: (step: string) => void) {
  progress("INSTANCE");
  guard(rootText("/etc/machine-id").trim() === writerInstance.replaceAll("-", ""));
  guard(
    Object.values(networkInterfaces()).some((rows) =>
      rows?.some((n) => n.family === "IPv4" && !n.internal && n.address === writerAddress)
    )
  );
  progress("LINGER");
  const prep = serviceUser("lyty");
  guard(command("/usr/bin/loginctl", ["show-user", "lyty", "-p", "Linger", "--value"], manual) === "yes");
  owner("/home/lyty", true, 1000);
  owner(data, true, 1000, undefined, 0o700);
  owner("/run/user/1000", true, 1000, undefined, 0o700);

  progress("INSTALLATION");
  const site = installation(config.gate);
  guard(digest(site.listener.hostKey) === config.hostKey);
  progress("ACCOUNTS");
  checkDedicatedAccounts(
    prep,
    site.service,
    site.login,
    command("/usr/bin/id", ["-G", site.service.name], manual)
  );
  progress("RUNTIME");
  guard(fileHash(node) === config.node);
  progress("BUSY");
  for (const path of [
    batchSocket,
    CLI_SOCKET,
    data + "/data-run.json",
    "/run/user/1000/docker.sock",
    "/run/user/1000/nm348-engine/engine.sock"
  ])
    guard(!inspect(path));
  const socket = inspect(pairingSocket);
  if (socket)
    guard(
      socket.isSocket() &&
        socket.uid === 0 &&
        socket.gid === site.service.gid &&
        (socket.mode & 0o7777) === 0o660
    );
  guard(command("/usr/bin/ss", ["-H", "-ltn", "sport", "=", ":43627"], manual) === "");
  progress("INVENTORY");
  const keys = rootText(keysFile, site.login.gid, 0o640);
  const history = readArchive();
  return {
    ...idleInventory({ registry: site.registry, keys, history }, !!socket, measuredWriterCapacity),
    socketIdentity: socket ? [socket.dev, socket.ino, socket.ctimeMs] : null
  };
}

type Snapshot = ReturnType<typeof idleInventory>;
export function confirmSnapshot(first: Snapshot, now: Snapshot) {
  guard(isDeepStrictEqual(first, now));
}
