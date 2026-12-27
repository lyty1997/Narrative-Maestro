/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：生成一次性只读启动盘，只含测试程序、迁移和管理员指定的公开设备信息。
 */

import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { build } from "esbuild";
import type { SshDevice } from "@narrative-maestro/shared";
import { authorizedKey, matchWriter } from "../remote/restrictions.ts";
import { system, win } from "../native-check/process.ts";
import { bundleSea, seaConfig } from "../native/sea.ts";
import { sshFingerprint } from "../remote/authenticated-key.ts";
import { original, question, secondQuestion, suggestion, unknown } from "./scenario.ts";

const root = resolve(import.meta.dirname, "../..");
const cloudInit = `#cloud-config
users: []
ssh_pwauth: false
package_update: false
package_upgrade: false
cloud_config_modules: [runcmd]
cloud_final_modules: [scripts-user, power-state-change]
runcmd:
  - |
    (
      set -e
      mount -o ro,umask=077 /dev/vdb1 /mnt
      echo NM-OS "$(uname -rsmo)"
      bash /mnt/guest.sh
    ) > /dev/ttyS0 2>&1 || echo NM-FAILED >/dev/ttyS0
power_state:
  mode: poweroff
  delay: now
  timeout: 40
  condition: true
`;
export async function seed(dir: string, deviceId: string, entryId: string, key: string): Promise<void> {
  const put = (name: string, data: string): void => {
    writeFileSync(join(dir, name), data.replaceAll("\r\n", "\n"), { flag: "wx" });
  };
  put("meta-data", "instance-id: nm521-test\nlocal-hostname: nm521\n");
  put("user-data", cloudInit);
  // 两个脚本都在 Ubuntu 解析。Windows 检出时可能采用 CRLF。
  for (const file of ["guest.sh", "prepare.sh"])
    put(file, readFileSync(join(import.meta.dirname, file), "utf8"));
  put("keys", authorizedKey(key));
  put("writer", matchWriter);
  put(
    "fixtures",
    [original, question, secondQuestion, unknown.trim(), ...suggestion.trim().split(/\s+/u)].join("\n") + "\n"
  );
  const record: SshDevice = {
    deviceId,
    fingerprint: sshFingerprint(key),
    entries: [{ entryId, assistant: "antigravity" }]
  };
  put("registry.json", '{"transportUid":TRANSPORT_UID,"devices":[' + JSON.stringify(record) + "]}");
  await bundleSea(dir, "gate", {});
  put("gate.json", seaConfig("/mnt/gate.mjs", "/opt/maestro-gate"));
  execFileSync(
    win ? join(system, "tar.exe") : "/usr/bin/tar",
    ["-cf", "migrations.tar", "-C", join(root, "packages/core/migrations"), "."],
    { cwd: dir }
  );
  await build({
    entryPoints: ["scripts/remote-check/guest.ts"],
    absWorkingDir: root,
    bundle: true,
    platform: "node",
    target: "node26",
    format: "esm",
    outfile: join(dir, "fixture.mjs"),
    banner: {
      js: 'import {createRequire as localRequire} from "node:module";const require=localRequire(import.meta.url);'
    }
  });
}
