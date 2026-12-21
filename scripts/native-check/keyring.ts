/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：在独立总线和临时用户目录验证真实系统存储，核实服务进程，再允许原生测试写入。
 */

import { randomBytes } from "node:crypto";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as pause } from "node:timers/promises";
import { clean, win, system } from "./process.ts";
import { loadVault, vaultEnvironment } from "../native/windows-vault.ts";

function ownProcess(child: ChildProcess) {
  let closed = false;
  const done = new Promise<void>((resolve) => {
    child.once("error", () => undefined);
    child.once("close", () => {
      closed = true;
      resolve();
    });
  });
  return async () => {
    if (!closed) child.kill("SIGTERM");
    const timer = setTimeout(() => {
      if (!closed) child.kill("SIGKILL");
    }, 4000);
    try {
      await done;
    } finally {
      clearTimeout(timer);
    }
  };
}

export function testVaultAvailable() {
  return win
    ? process.env["RUNNER_ENVIRONMENT"] === "github-hosted" && process.env["GITHUB_ACTIONS"] === "true"
    : process.env["NM_TEST_NATIVE_KEYRING"] === "1";
}

// Windows 测试限定于一次性的官方托管运行器，不访问个人 Windows 凭据。
// Linux 每次重新启动专属服务，只保留该夹具的密钥环目录和测试口令。
export function privateVault(cwd: string) {
  if (win) {
    if (!testVaultAvailable()) throw new Error("系统凭据验证仅可在临时 Windows 运行器执行");
    return { start: () => Promise.resolve(clean(cwd)), close: () => Promise.resolve() };
  }
  const home = mkdtempSync(join(tmpdir(), "nm-ring-"));
  const path = join(home, "bus");
  const address = "unix:path=" + path;
  const env: NodeJS.ProcessEnv = {
    NODE_ENV: "test",
    HOME: home,
    PATH: "/usr/bin:/bin",
    LANG: "C.UTF-8",
    TMPDIR: home,
    XDG_RUNTIME_DIR: home,
    XDG_DATA_HOME: join(home, "data"),
    XDG_CACHE_HOME: join(home, "cache"),
    XDG_CONFIG_HOME: join(home, "config"),
    DBUS_SESSION_BUS_ADDRESS: address
  };
  const key = Buffer.from(randomBytes(16).toString("hex"));
  const stops: (() => Promise<void>)[] = [];
  async function stop() {
    while (stops.length) await stops.pop()?.();
  }
  const close = async () => {
    await stop();
    key.fill(0);
    rmSync(home, { recursive: true, force: true });
    if (existsSync(home)) throw new Error("临时密钥环尚未回收");
  };
  async function start() {
    await stop();
    const bus = spawn("/usr/bin/dbus-daemon", ["--session", "--nofork", "--address=" + address], {
      env,
      cwd: home,
      stdio: "ignore",
      shell: false
    });
    stops.push(ownProcess(bus));
    for (let i = 0; i < 80 && !existsSync(path); i++) await pause(50);
    if (!bus.pid || !existsSync(path)) throw new Error("无法启动独立用户总线");
    const daemon = spawn(
      "/usr/bin/gnome-keyring-daemon",
      ["--foreground", "--unlock", "--components=secrets", "--control-directory=" + join(home, "keyring")],
      { env, cwd: home, stdio: ["pipe", "ignore", "ignore"], shell: false }
    );
    stops.push(ownProcess(daemon));
    daemon.stdin.on("error", () => undefined);
    daemon.stdin.end(key);
    for (let i = 0; i < 70 && daemon.pid && daemon.exitCode === null; i++) {
      const info = spawnSync(
        "/usr/bin/gdbus",
        [
          "call",
          "--session",
          "--dest",
          "org.freedesktop.DBus",
          "--object-path",
          "/org/freedesktop/DBus",
          "--method",
          "org.freedesktop.DBus.GetConnectionUnixProcessID",
          "org.freedesktop.secrets"
        ],
        { env, cwd: home, stdio: ["ignore", "pipe", "ignore"], timeout: 1200, maxBuffer: 1024, shell: false }
      );
      if (info.status === 0 && info.stdout.toString().trim() === "(uint32 " + String(daemon.pid) + ",)")
        return { ...clean(cwd), DBUS_SESSION_BUS_ADDRESS: address };
      await pause(50);
    }
    throw new Error("未能核对独立密钥环进程");
  }
  return { start, close };
}

// 在同一运行器只加载固定系统接口，隔离环境块的影响。没有输入，不读写任何凭据。
export function checkWindowsHost(cwd: string): void {
  if (!win || !testVaultAvailable()) return;
  const current = vaultEnvironment(clean(cwd));
  const { NODE_ENV, SystemRoot, WINDIR, PATH, TEMP, TMP, USERPROFILE } = current;
  const prior = { NODE_ENV, SystemRoot, WINDIR, PATH, TEMP, TMP, USERPROFILE };
  for (const [label, env] of [
    ["原环境", prior],
    ["系统目录", current]
  ] as const) {
    const start = Date.now();
    const result = spawnSync(
      join(system, "WindowsPowerShell", "v1.0", "powershell.exe"),
      ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", loadVault + '[Console]::Write("ok")'],
      {
        env,
        cwd: system,
        windowsHide: true,
        shell: false,
        stdio: ["ignore", "pipe", "ignore"],
        maxBuffer: 256,
        timeout: 40000,
        killSignal: "SIGKILL"
      }
    );
    const problem: NodeJS.ErrnoException | undefined = result.error;
    const ok = !problem && result.status === 0 && result.stdout.toString() === "ok";
    console.log(
      "Windows 存储接口",
      label,
      ok ? "加载成功" : problem?.code === "ETIMEDOUT" ? "加载超时" : "加载失败",
      "状态",
      result.status,
      "毫秒",
      Date.now() - start
    );
  }
}
