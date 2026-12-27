/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：隔离编译按钮测试并核对已安装提醒组件。两项独立判定，不使用个人验证或真实桌面。
 */

import { execFileSync, spawnSync } from "node:child_process";
import assert from "node:assert/strict";
import { writeFileSync, unlinkSync } from "node:fs";
import { dirname, join } from "node:path";
import { type Registration, windowsReminder } from "../native/package.ts";
import { vaultEnvironment } from "../native/windows-vault.ts";
import { verifiedWindow, displayFrame } from "../native/reminder-window.ts";

// 构建节点只用临时目录和虚构的窗口数据，不触及本人凭据或个人桌面。
export function checkReminderWindow(temp: string, cwd: string, row: Registration): void {
  const dir = dirname(row.path),
    expected = row.package.files[windowsReminder];
  if (!expected) throw new Error("缺少提醒组件摘要");
  const program = verifiedWindow(dir, expected);
  assert.throws(() => verifiedWindow(cwd, expected));
  const config = program + ".config";
  writeFileSync(config, "test", { flag: "wx" });
  try {
    assert.throws(() => verifiedWindow(dir, expected));
  } finally {
    unlinkSync(config);
  }
  if (process.env["RUNNER_ENVIRONMENT"] !== "github-hosted" || process.env["GITHUB_ACTIONS"] !== "true")
    return;
  const env = vaultEnvironment();
  const compiler = "C:\\Windows\\Microsoft.NET\\Framework64\\v4.0.30319\\csc.exe";
  const check = join(temp, "test-notice.exe");
  execFileSync(
    compiler,
    [
      "/nologo",
      "/noconfig",
      "/target:exe",
      "/platform:x64",
      "/warnaserror+",
      "/codepage:65001",
      "/reference:System.dll",
      "/reference:System.Core.dll",
      "/reference:System.Windows.Forms.dll",
      "/reference:System.Drawing.dll",
      "/main:ReminderWindowCheck",
      "/out:" + check,
      join(import.meta.dirname, "../native/WindowsReminder.cs"),
      join(import.meta.dirname, "ReminderWindowCheck.cs")
    ],
    { cwd: temp, timeout: 60000, stdio: "inherit" }
  );
  const options = {
    cwd: "C:\\Windows\\System32",
    env,
    timeout: 25000,
    windowsHide: true,
    shell: false,
    maxBuffer: 4096
  } as const;
  const windows = spawnSync(check, [], { ...options, encoding: "utf8" });
  assert.ok(
    !windows.error && windows.status === 0 && windows.stdout.trim() === "Window isolation OK",
    "测试窗体未能核对状态或按钮"
  );
  const until = Date.now() + 280000;
  for (const [input, status] of [
    [displayFrame(1, 1, { kind: "offer", until }) + displayFrame(1, 2), 0],
    ["1\t1\tcontinue\t0\t\n", 1],
    ["x".repeat(131073), 1],
    ["", 0]
  ] as const) {
    const result = spawnSync(program, [], { ...options, input });
    assert.ok(
      !result.error && result.status === status && !result.stdout.length,
      "窗口拒绝非法输入、显示或退出失败"
    );
  }
  console.log("独立 Windows 窗体核对多份提醒、按钮、锁屏清除和唤醒。发行组件核对管道和退出，未调用本人验证");
}
