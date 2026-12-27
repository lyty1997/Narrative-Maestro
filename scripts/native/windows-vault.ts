/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：仅操作本程序当前用户、本机不漫游的通用凭据，固定组件随版本包交付。
 */

import { dirname, join } from "node:path";
import { fileHash, inspect } from "./files.ts";
import { windowsStore } from "./package.ts";

declare const __MAESTRO_VAULT_SHA__: string;

export function verifiedStore(dir: string, expected: string) {
  const file = join(dir, windowsStore);
  if (!expected || inspect(file + ".config") || fileHash(file) !== expected)
    throw new Error("系统存储组件与发行包不符");
  return file;
}
export function windowsVault(): string {
  return verifiedStore(dirname(process.execPath), __MAESTRO_VAULT_SHA__);
}

export function vaultEnvironment(): NodeJS.ProcessEnv {
  return {
    NODE_ENV: "production",
    SystemRoot: "C:\\Windows",
    WINDIR: "C:\\Windows",
    SystemDrive: "C:",
    PATH: "C:\\Windows\\System32"
  };
}

export function vaultStage(status: number | null): string {
  switch (status) {
    case 21:
      return "系统存储接口加载失败";
    case 22:
      return "系统存储输入无效";
    case 23:
      return "系统存储读取失败";
    case 24:
      return "系统存储写入失败";
    case 25:
      return "系统存储清理失败";
    case 26:
      return "系统存储核对失败";
    case 27:
      return "当前登录不支持系统存储";
    case null:
      return "系统存储进程中断";
    default:
      return "系统存储进程失败";
  }
}
