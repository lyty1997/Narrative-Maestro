/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：验证开发启动器的信号处理及子进程最终回收。
 */
import { spawnSync } from "node:child_process";
import { describe, expect, it } from "vitest";

describe.skipIf(process.platform !== "linux")("开发进程生命周期", () => {
  it.each([
    "tty",
    "background",
    "pnpm_term",
    "controller_kill",
    "worker_kill",
    "hot_reload",
    "fatal",
    "detached_child",
    "timeout",
    "api_only",
    "web_only",
    "close_failure",
    "runtime_timeout",
    "runtime_signal",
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
