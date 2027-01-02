/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：用独立 SQLite 进程核对写作机服务独占期、异常回收和原件绑定。
 */
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, onTestFinished, test, vi } from "vitest";
import { withSiteLock } from "../../scripts/cross-machine/managed-site-lock.ts";

function local() {
  const base = realpathSync.native(mkdtempSync(join(tmpdir(), "nm-site-lock-")));
  onTestFinished(() => {
    rmSync(base, { recursive: true, force: true });
  });
  const path = join(base, "service.lock");
  const create = () => {
    writeFileSync(path, "", { flag: "wx", mode: 0o600 });
  };
  return { base, path, create };
}

// 只有真正的 SQLITE_BUSY (5) 说明另一个持有者还在，启动失败不能算互斥有效。
function other(path: string) {
  const code = [
    "import { DatabaseSync } from 'node:sqlite';",
    "const db = new DatabaseSync(process.argv[1], { timeout:0 });",
    "try { db.exec('BEGIN EXCLUSIVE'); }",
    "catch (e) { if (e.errcode !== 5) throw e; process.exitCode=5; }",
    "finally { db.close(); }"
  ].join("\n");
  const child = spawnSync(process.execPath, ["--input-type=module", "-e", code, path], {
    timeout: 5000,
    windowsHide: true,
    stdio: "ignore"
  });
  expect([child.error, child.signal]).toEqual([undefined, null]);
  return child.status;
}

test("固定写作机独占到异步收尾完成，第二个进程和同进程重入都不能领取", async () => {
  const { base, path, create } = local();
  create();
  expect(other(path)).toBe(0);
  const second = vi.fn(() => Promise.resolve());
  const fail = Error("cleanup");
  await expect(
    withSiteLock(base, async (check) => {
      expect(other(path)).toBe(5);
      await expect(withSiteLock(base, second)).rejects.toThrow();
      await Promise.resolve();
      check();
      expect(other(path)).toBe(5);
      throw fail;
    })
  ).rejects.toBe(fail);
  expect(second).not.toHaveBeenCalled();
  expect(other(path)).toBe(0);
  await withSiteLock(base, second);
  expect(second).toHaveBeenCalledTimes(1);
}, 30000);

test("不自建缺失锁，不接管旧数据库、别名或残留日志", async () => {
  const { base, path, create } = local();
  const use = vi.fn(() => Promise.resolve());
  await expect(withSiteLock(base, use)).rejects.toThrow();
  expect(existsSync(path)).toBe(false);
  create();
  for (const suffix of ["-journal", "-wal", "-shm"]) {
    mkdirSync(path + suffix);
    await expect(withSiteLock(base, use)).rejects.toThrow();
    rmSync(path + suffix, { recursive: true });
  }
  linkSync(path, join(base, "alias"));
  await expect(withSiteLock(base, use)).rejects.toThrow();
  renameSync(path, join(base, "old"));
  writeFileSync(path, "not empty", { mode: 0o600 });
  await expect(withSiteLock(base, use)).rejects.toThrow();
  expect(use).not.toHaveBeenCalled();
});

test.runIf(process.platform === "linux")("运行中目录放宽、锁替换及权限漂移须在继续和返回时拒绝", async () => {
  const { base, path, create } = local();
  create();
  await expect(
    withSiteLock(base, (check) => {
      chmodSync(base, 0o750);
      expect(check).toThrow();
      chmodSync(base, 0o700);
      chmodSync(path, 0o640);
      expect(check).toThrow();
      chmodSync(path, 0o600);
      check();
      renameSync(path, join(base, "previous"));
      create();
      expect(check).toThrow();
      return Promise.resolve();
    })
  ).rejects.toThrow();
});
