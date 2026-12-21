/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：跨进程凭据只走当前用户的本机系统存储，固定入口、私有管道和有界同步调用。
 */

import { spawnSync } from "node:child_process";
import { CliPairCodeSchema } from "@narrative-maestro/shared";
import { vaultEnvironment, vaultStage, windowsVault } from "./windows-vault.ts";

// 隔离模式不加载工作目录、用户 Python 包或任意插件。不要在后台解锁、
// 弹出登录提示或自动创建密钥环。只操作专属命名空间和精确的单个槽位。
const linuxVault = String.raw`
import gi
import re
import sys
gi.require_version("Secret", "1")
from gi.repository import Secret

def main() -> int:
    action, slot, proof = sys.stdin.read().splitlines()
    if not re.fullmatch("[a-f0-9]{64}", slot):
        return 1
    schema = Secret.Schema.new("org.NarrativeMaestro.DelegationV2", Secret.SchemaFlags.NONE,
                               {"slot": Secret.SchemaAttributeType.STRING})
    service = Secret.Service.get_sync(Secret.ServiceFlags.OPEN_SESSION, None)
    attrs = {"slot": slot}
    def find() -> list[Secret.Item]:
        return service.search_sync(schema, attrs, Secret.SearchFlags.ALL, None)
    items = find()
    if len(items) > 1 or any(item.get_locked() for item in items):
        return 1
    if action == "put":
        default = Secret.Collection.for_alias_sync(service, Secret.COLLECTION_DEFAULT,
                                                   Secret.CollectionFlags.NONE, None)
        if items or not default or default.get_locked() or not re.fullmatch("[a-zA-Z0-9_-]{43}", proof):
            return 1
        value = Secret.Value.new(proof, -1, "text/plain")
        Secret.Item.create_sync(default, schema, attrs, "Narrative Maestro", value,
                                Secret.ItemCreateFlags.NONE, None)
        if Secret.password_lookup_sync(schema, attrs, None) != proof:
            return 1
    elif action == "get":
        if items:
            item = items[0]
            if not item.load_secret_sync(None):
                return 1
            sys.stdout.write(item.get_secret().get_text())
        return 0
    elif action == "drop":
        if items and not items[0].delete_sync(None):
            return 1
        if find():
            return 1
    else:
        return 1
    sys.stdout.write("ok")
    return 0

sys.exit(main())
`;

export class VaultUnavailable extends Error {}

function systemAdapter(): { file: string; cwd: string; args: string[]; env: NodeJS.ProcessEnv } {
  const env = process.env;
  if (process.platform === "win32" && env["SystemRoot"]?.toLowerCase() === "c:\\windows") {
    const cwd = "C:\\Windows\\System32";
    return {
      file: cwd + "\\WindowsPowerShell\\v1.0\\powershell.exe",
      cwd,
      args: ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", windowsVault],
      env: vaultEnvironment(env)
    };
  }
  const address = env["DBUS_SESSION_BUS_ADDRESS"];
  if (process.platform !== "linux" || !address || !/^unix:(path|abstract)=[^;\r\n]+$/u.test(address))
    throw new VaultUnavailable();
  return {
    file: "/usr/bin/python3",
    args: ["-I", "-c", linuxVault],
    cwd: "/",
    env: { NODE_ENV: "production", PATH: "/usr/bin:/bin", DBUS_SESSION_BUS_ADDRESS: address, LANG: "C.UTF-8" }
  };
}

function exchange(action: "get" | "put" | "drop", slot: string, secret?: Buffer): Buffer {
  if (!/^[a-f0-9]{64}$/u.test(slot) || (action === "put" && secret?.length !== 32))
    throw new VaultUnavailable();
  const { file, args, env, cwd } = systemAdapter();
  const input = Buffer.from([action, slot, secret?.toString("base64url") ?? "", ""].join("\n"), "ascii");
  try {
    const result = spawnSync(file, args, {
      input,
      cwd,
      env,
      stdio: ["pipe", "pipe", "ignore"],
      shell: false,
      windowsHide: true,
      timeout: process.platform === "win32" ? 40000 : 15000,
      killSignal: "SIGKILL",
      maxBuffer: 256
    });
    if (result.error) {
      const err: NodeJS.ErrnoException = result.error;
      throw new VaultUnavailable(err.code === "ETIMEDOUT" ? "系统存储运行超时" : "系统存储启动失败");
    }
    if (result.status !== 0 || !Buffer.isBuffer(result.stdout))
      throw new VaultUnavailable(
        process.platform === "win32" ? vaultStage(result.status) : "系统存储进程失败"
      );
    return result.stdout;
  } finally {
    input.fill(0);
  }
}

export interface Vault {
  put(slot: string, proof: Buffer): void;
  get(slot: string): Buffer | undefined;
  drop(slot: string): void;
}

export const vault: Vault = {
  put(slot, proof) {
    if (exchange("put", slot, proof).toString() !== "ok") throw new VaultUnavailable();
  },
  get(slot) {
    const output = exchange("get", slot);
    try {
      if (output.length === 0) return;
      const proof = CliPairCodeSchema.safeParse(output.toString("utf8"));
      if (!proof.success) throw new VaultUnavailable();
      return Buffer.from(proof.data, "base64url");
    } finally {
      output.fill(0);
    }
  },
  drop(slot) {
    if (exchange("drop", slot).toString() !== "ok") throw new VaultUnavailable();
  }
};
