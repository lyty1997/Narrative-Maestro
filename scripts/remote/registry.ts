/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：同一管理员锁内以原件核对和原子替换维护设备清单及固定公钥，失败时只回退本次内容。
 */

import {
  closeSync,
  fchmodSync,
  fchownSync,
  fsyncSync,
  openSync,
  renameSync,
  unlinkSync,
  writeFileSync
} from "node:fs";
import { isDeepStrictEqual } from "node:util";
import { randomUUID } from "node:crypto";
import { dirname, join } from "node:path";
import { CLI_CONFIG, type SshRegistry } from "@narrative-maestro/shared";
import { deviceRegistry } from "../../packages/core/src/services/cli-device.ts";
import { installation, keysMatch, pendingDevices, writerPending, type Installation } from "./installation.ts";
import { insist, manual, rootText, SetupStop } from "./system.ts";
import { exclusive } from "./prepare.ts";
import { keysFile } from "./restrictions.ts";

export function replaceOwned(
  file: string,
  gid: number,
  before: string,
  after: string,
  beforePublish?: () => void
): void {
  const parent = dirname(file);
  const temp = join(parent, ".device-" + randomUUID());
  const fd = openSync(temp, "wx", 0o600);
  let staged = true;
  try {
    try {
      writeFileSync(fd, after);
      fchownSync(fd, 0, gid);
      fchmodSync(fd, 0o640);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    insist(rootText(file, gid, 0o640) === before && rootText(temp, gid, 0o640) === after, manual);
    beforePublish?.();
    renameSync(temp, file);
    staged = false;
    const directory = openSync(parent, "r");
    try {
      fsyncSync(directory);
    } finally {
      closeSync(directory);
    }
    insist(rootText(file, gid, 0o640) === after, manual);
  } finally {
    if (staged) unlinkSync(temp);
  }
}
const incomplete = "预登记写入中断，回退未核实。请管理员检查受管清单和专用公钥。";

// 受管登记可在锁内追加本地许可和容量核验。原件只读，不能替换待写内容。
export type RegistrationCheck = (write: {
  part: "registry" | "keys" | "publish" | "installed";
  previous: string;
  data: string;
  keys: string;
}) => true;

export async function register(
  site: Installation,
  registry: SshRegistry,
  extra: string,
  hash: string,
  signal: AbortSignal,
  check?: RegistrationCheck
): Promise<void> {
  const data = JSON.stringify(registry) + "\n";
  const config = site.service.gid,
    keys = site.login.gid;
  await exclusive(async () => {
    signal.throwIfAborted();
    insist(isDeepStrictEqual(installation(hash), site), manual);
    const previous = rootText(CLI_CONFIG, config, 0o640);
    const before = rootText(keysFile, keys, 0o640);
    const next = before + extra;
    insist(
      JSON.stringify(deviceRegistry(previous)) === JSON.stringify(site.registry) &&
        keysMatch(site.registry, before) &&
        keysMatch(deviceRegistry(data), next) &&
        Buffer.byteLength(data) <= 1024 * 1024 &&
        Buffer.byteLength(next) <= 1024 * 1024,
      manual
    );
    function verify(part: Parameters<RegistrationCheck>[0]["part"]) {
      signal.throwIfAborted();
      if (check) insist(Object.is(check({ part, previous, data, keys: next }), true), manual);
      signal.throwIfAborted();
    }
    verify("registry");
    try {
      replaceOwned(CLI_CONFIG, config, previous, data);
      // 公钥最后才可用。先确认服务能把这份新登记识别为待核对。
      const waiting = await pendingDevices({ ...site, registry });
      const added = registry.devices.at(-1);
      insist(added && waiting?.includes(added.deviceId), writerPending);
      verify("keys");
      // 待核对和临时文件落盘都可能跨过许可截止，公钥改名后才生效。
      function beforePublish() {
        verify("publish");
      }
      replaceOwned(keysFile, keys, before, next, check ? beforePublish : undefined);
      const installed = installation(hash);
      insist(
        JSON.stringify(installed.registry) === JSON.stringify(registry) &&
          installed.listener.control === site.listener.control,
        manual
      );
      // 安装已完整且仍持锁。此处失败与写盘失败走相同的原件回退。
      if (check) verify("installed");
    } catch (e) {
      try {
        if (rootText(keysFile, keys, 0o640) === next) replaceOwned(keysFile, keys, next, before);
        if (rootText(CLI_CONFIG, config, 0o640) === data) replaceOwned(CLI_CONFIG, config, data, previous);
        insist(
          rootText(CLI_CONFIG, config, 0o640) === previous && rootText(keysFile, keys, 0o640) === before,
          incomplete
        );
      } catch {
        throw new SetupStop(incomplete);
      }
      throw new SetupStop((e instanceof SetupStop ? e.message : "无法写入设备登记。") + "已回退本次预登记。");
    }
  });
}
