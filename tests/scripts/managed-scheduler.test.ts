/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：用任务计划程序状态序列核对当前实例、派发前撤销、断管和旧结果。
 */
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { expect, it, vi } from "vitest";
import { confirmTask, taskSlot } from "../../scripts/cross-machine/managed-scheduler.ts";
import { schedulerProgram } from "../../scripts/cross-machine/managed-scheduler-program.ts";
import { inboxProgram } from "../../scripts/cross-machine/desktop-inbox.ts";

const a = "bb8c2b97-dca1-48a9-8b3c-7a257e04391c";
const b = "8f012c8e-374f-4407-a832-1a39f963c5c7";
const boot = "READY A\r\n";
const open = boot + "RUNNING A " + a + "\r\n";
const done = open + "DONE A " + a + "\r\n";
it.runIf(process.platform === "win32")(
  "控制帧独占封存并拒绝占用、错序、混放、链接及重复发布",
  { timeout: 30000 },
  () => {
    const dir = mkdtempSync(join(tmpdir(), "nm-frame-"));
    try {
      const exe = join(dir, "fixture.exe");
      const built = spawnSync(
        String.raw`C:\Windows\Microsoft.NET\Framework64\v4.0.30319\csc.exe`,
        [
          "/nologo",
          "/noconfig",
          "/warnaserror+",
          "/platform:x64",
          "/reference:System.dll,System.Core.dll",
          "/out:" + exe,
          ...[
            "scripts/cross-machine/LabControl.cs",
            "scripts/cross-machine/LabControlFolders.cs",
            "tests/scripts/LabControlCheck.cs"
          ].map((file) => join(process.cwd(), file))
        ],
        { windowsHide: true, encoding: "utf8", timeout: 12000 }
      );
      expect(built.status, built.stdout + built.stderr).toBe(0);
      const run = spawnSync(exe, [], { cwd: dir, encoding: "utf8", windowsHide: true, timeout: 10000 });
      expect(run.status, run.stderr).toBe(0);
      expect(run.stdout.trim()).toBe("FRAME_OK");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
);
function launch(frames: string[], code: number | null = 0, check: () => void = () => undefined) {
  const allow = vi.fn();
  const stopped = vi.fn();
  const output = Readable.from(frames.map((s) => Buffer.from(s)));
  const result = confirmTask(
    "A",
    { output, permit: allow, close: Promise.resolve(code), interrupt: stopped },
    check
  );
  return { allow, stopped, result };
}

it("仅接受指定的两个本机普通账号", () => {
  expect(taskSlot("nm-lab-a")).toBe("A");
  expect(taskSlot("nm-lab-b")).toBe("B");
  for (const name of ["nm-lab-A", "A", "nm-lab-a ", "Administrator", "", "nm-lab-a\n"])
    expect(() => taskSlot(name)).toThrow();
});
it("分片与合并读取都只许可一次并等待同一实例和管道退出", async () => {
  for (const parts of [
    [boot, open.slice(boot.length), done.slice(open.length)],
    Array.from(done),
    [boot, done.slice(boot.length)]
  ]) {
    const seen: string[] = [];
    const r = launch(parts, 0, () => {
      seen.push("checked");
    });
    r.allow.mockImplementation(() => seen.push("allowed"));
    await expect(r.result).resolves.toBeUndefined();
    expect(seen).toEqual(["checked", "allowed"]);
    expect(r.stopped).not.toHaveBeenCalled();
  }
});
it("调度器就绪后贴近实际派发再次核查，期间撤销就关闭管道", async () => {
  const r = launch([boot], 0, () => {
    throw Error("stopped");
  });
  await expect(r.result).rejects.toThrow();
  expect(r.allow).not.toHaveBeenCalled();
  expect(r.stopped).toHaveBeenCalledOnce();
});
it.each([
  ["提前发终态", done, 0],
  ["无实例", boot, 0],
  ["未确认", open, 0],
  ["无回报", "", 0],
  ["上次退出", boot + "DONE A " + a + "\r\n", 0],
  ["错误账号", done.replace("READY A", "READY B"), 0],
  ["交叉回读", done.replace("DONE A", "DONE B"), 0],
  ["不同实例", done.replace(a, b), 0],
  ["空编号", done.replaceAll(a, "00000000-0000-0000-0000-000000000000"), 0],
  ["重复", boot + done, 0],
  ["错序", done.slice(boot.length), 0],
  ["不完整", done.slice(0, -1), 0],
  ["额外输出", done + " ", 0],
  ["高位字符", done.replace("A", "\u00c1"), 0],
  ["超限", "Z".repeat(600), 0],
  ["异常退出", done, 1],
  ["管道中止", done, null]
] as const)("拒绝%s并且不重复授权", async (_case, s, code) => {
  const r = launch(_case !== "提前发终态" && s.startsWith(boot) ? [boot, s.slice(boot.length)] : [s], code);
  await expect(r.result).rejects.toThrow();
  expect(r.allow.mock.calls.length).toBeLessThan(2);
  expect(r.stopped).toHaveBeenCalledOnce();
});
const shellTimeout = 30_000;
for (const [name, program] of [
  ["任务调度", schedulerProgram],
  ["双包收件", inboxProgram]
] as const) {
  it.runIf(process.platform === "win32")(
    `用 Windows PowerShell 解析${name}程序，拒绝非专用服务身份`,
    { timeout: 2 * shellTimeout + 5_000 },
    () => {
      const shell = "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe";
      const options = { encoding: "utf8" as const, timeout: shellTimeout, windowsHide: true };
      const args = ["-NoProfile", "-NonInteractive", "-Command"];
      const check = spawnSync(
        shell,
        [
          ...args,
          "$ErrorActionPreference='Stop'; $null=[ScriptBlock]::Create([Console]::In.ReadToEnd()); 'OK'"
        ],
        { ...options, input: program }
      );
      expect(check.error).toBeUndefined();
      expect(check.status).toBe(0);
      expect(check.stdout.trim()).toBe("OK");
      const result = spawnSync(shell, [...args, program], {
        ...options,
        env: { NODE_ENV: "test", SystemRoot: "C:\\Windows", NM_SLOT: "A", NM_MODE: "inspect" }
      });
      expect(result.error).toBeUndefined();
      expect(result.status).toBe(31);
      expect(result.stdout).toBe("");
    }
  );
}
it.runIf(process.platform === "win32")(
  "正式管道仅收一个许可字节，管理端丢失或重复写时均通知停止",
  { timeout: 30000 },
  async () => {
    const from = schedulerProgram.indexOf("$pipe=[Console]");
    const until = schedulerProgram.indexOf("$entry=Confirm-LabIdle", from);
    expect(from).toBeGreaterThan(0);
    expect(until).toBeGreaterThan(from);
    const wait = schedulerProgram.slice(from, until);
    expect(wait).not.toMatch(/\.Run\(|Schedule\.Service/);
    for (const mode of ["close", "extra"]) {
      const code =
        wait +
        "\nif($disconnected.IsCompleted){exit 40}; [Console]::WriteLine('watching'); [Console]::Out.Flush(); if(!$disconnected.Wait(4000)){exit 41}; [Console]::WriteLine('stopped')";
      const child = spawn(
        "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe",
        ["-NoProfile", "-NonInteractive", "-Command", code],
        { windowsHide: true }
      );
      const closed = once(child, "close");
      const lines = child.stdout.setEncoding("utf8");
      child.stdin.write("G");
      let out = "";
      for await (const buf of lines) {
        out += String(buf);
        if (out.trim() === "watching") child.stdin.end(mode === "extra" ? "G" : "");
      }
      expect((await closed)[0]).toEqual(0);
      expect(out.trim().split(/\r?\n/u)).toEqual(["watching", "stopped"]);
    }
  }
);
