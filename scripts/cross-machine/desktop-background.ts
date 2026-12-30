/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：隔离普通账号在非交互任务里使用原版离线安装器和图形配对函数，短码不经过命令行。
 */
import { execFileSync } from "node:child_process";
import { closeSync, openSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { authenticate, hasPendingAnswer } from "../native/auth.ts";
import { directory, inspect, sameFile } from "../native/files.ts";
import type { Registration } from "../native/package.ts";
import { writerAddress } from "./dedicated.ts";
import { guard } from "./lab.ts";

export function checkBatchIdentity(user: string) {
  guard(process.platform === "win32" && (user === "nm-lab-a" || user === "nm-lab-b"));
  const result = execFileSync(
    "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe",
    [
      "-NoProfile",
      "-NonInteractive",
      "-Command",
      "$ErrorActionPreference='Stop';$me=[Security.Principal.WindowsIdentity]::GetCurrent();" +
        "if((Get-Process -Id $PID).SessionId -ne 0 -or $me.Groups.Value -notcontains 'S-1-5-3' " +
        "-or $me.Groups.Value -contains 'S-1-5-32-544' -or !(Test-Path 'HKCU:\\Software')){exit 1};" +
        "if($env:USERPROFILE -ne ('C:\\Users\\'+$env:USERNAME)){exit 2};$me.Name;$me.User.Value"
    ],
    { windowsHide: true, encoding: "utf8", timeout: 15000 }
  );
  const [name, sid, ...rest] = result.trim().split(/\r?\n/u);
  guard(name?.toLowerCase() === "nm-35d23f71\\" + user && sid && !rest.length);
  return sid;
}

// 菜单输入只有离线安装选项和本轮固定路径，不含账号、设备码、作品或其他凭据。
export function installOffline(exe: string, dest: string) {
  const parent = directory(dirname(dest));
  guard(parent === dirname(dest) && !inspect(dest));
  const file = join(parent, "offline.txt");
  writeFileSync(file, ["6", dest, "0", "YES", ""].join("\n"), { flag: "wx", flush: true });
  const first = inspect(file);
  guard(first && sameFile(first, first));
  const fd = openSync(file, "r");
  try {
    execFileSync(exe, [], {
      cwd: parent,
      windowsHide: true,
      timeout: 60000,
      stdio: [fd, "ignore", "ignore"]
    });
  } finally {
    closeSync(fd);
    guard(directory(parent) === parent && sameFile(first, inspect(file)));
    unlinkSync(file);
  }
}

export function firstPairDialog(host: string, value: string) {
  guard(host === writerAddress && /^[A-Z2-9]{4}-[A-Z2-9]{4}$/u.test(value));
  return {
    address: { host: writerAddress, port: 43627 },
    readCode(signal: AbortSignal) {
      const code = value;
      value = "";
      signal.throwIfAborted();
      guard(code);
      return Promise.resolve(code);
    }
  };
}

export async function firstBackgroundPair(
  row: Registration,
  host: string,
  value: string,
  signal: AbortSignal
) {
  signal.throwIfAborted();
  guard(row.entry.target === null && !hasPendingAnswer(row));
  const dialog = firstPairDialog(host, value);
  value = "";
  guard((await authenticate(row, signal, false, dialog)) === 0);
}
