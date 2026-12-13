/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：验证开发启动器的信号处理及子进程最终回收。
 */
import { spawnSync } from "node:child_process";
import { describe, expect, it } from "vitest";

describe.skipIf(process.platform !== "linux")("开发进程生命周期", () => {
  it.each([
    ["0", "启动器 PID 无效"],
    ["1", "无法确认开发启动器的父子关系"]
  ])("父 PID %s 仍须通过真实进程链核验", (parent, message) => {
    // 新控制器的直接父进程是 Vitest。即使声明合法的父 PID 1，伪造中间作业仍会被拒绝。
    const wrapper = String(process.pid);
    const wrongJob = String(process.pid + 1);
    const result = spawnSync(
      process.execPath,
      ["scripts/dev-manager.mjs", "--controller", "api", wrongJob, wrapper, parent],
      { encoding: "utf8", timeout: 5000 }
    );
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(message);
  });
  it.each([
    "tty",
    "tty_term",
    "tty_job_kill",
    "tty_controller_kill",
    "background",
    "suspend_job",
    "suspend_bg_fg",
    "suspend_redirected",
    "suspend_redirected_stdout",
    "suspend_kill",
    "suspend_worker_kill",
    "suspend_worker_kill_child_first",
    "wall_clock",
    "offline_recovery",
    "pnpm_term",
    "controller_kill",
    "worker_kill",
    "worker_kill_without_ps",
    "hot_reload",
    "fatal",
    "detached_child",
    "timeout",
    "api_only",
    "listen_hosts",
    "web_only",
    "close_failure",
    "cold_web_cancel",
    "ready_web_term",
    "unexpected_web_term",
    "runtime_timeout",
    "runtime_signal",
    "runtime_api_signal",
    "runtime_web_signal",
    "runtime_ok"
  ])(
    "%s 后等待真实子进程退出",
    (mode) => {
      const result = spawnSync("python3", ["tests/helpers/dev_manager_probe.py", mode], {
        encoding: "utf8",
        timeout: 60_000,
        maxBuffer: 1_000_000
      });
      expect(result.error?.message).toBeUndefined();
      expect(`${result.stdout}\n${result.stderr}`).toContain(`PASS ${mode}`);
      expect(result.status).toBe(0);
    },
    65_000
  );
});
