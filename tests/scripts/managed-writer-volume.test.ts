/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：检查可用块、文件节点及目录身份，包含本机临时目录的只读实测。
 */
import type * as Fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, expect, it, vi } from "vitest";
import { writerVolume } from "../../scripts/cross-machine/managed-writer-volume.ts";

const probe = vi.hoisted(() => ({ statfs: vi.fn(), lstat: vi.fn() }));
vi.mock("node:fs", async (original) => ({
  ...(await original<typeof Fs>()),
  statfsSync: probe.statfs,
  lstatSync: probe.lstat
}));
const directory = { dev: 2n, ino: 1n, isDirectory: () => true };
const enough = { bsize: 4096n, blocks: 15n, bfree: 10n, bavail: 7n, files: 8n, ffree: 2n };
beforeEach(() => {
  probe.lstat.mockReset().mockReturnValue(directory);
  probe.statfs.mockReset().mockReturnValue(enough);
});

it("只认可普通用户可用块，不计特权预留块", () => {
  expect(writerVolume("fixture")).toEqual({ dev: 2n, bsize: 4096n, available: 7n, freeNodes: 2n });
  expect(probe.statfs).toHaveBeenCalledExactlyOnceWith("fixture", { bigint: true });
});

it.each([
  ["保留块", { bavail: 0n }],
  ["负数", { bavail: -1n }],
  ["块大小", { bsize: 0n }],
  ["节点耗尽", { ffree: 0n }],
  ["未知节点数", { files: undefined }],
  ["不可用统计", { files: (1n << 64n) - 1n }],
  ["块数矛盾", { bfree: 5n }],
  ["总量矛盾", { blocks: 9n }],
  ["节点矛盾", { ffree: 9n }]
] as const)("无法证明文件系统余量时拒绝 %s", (_, change) => {
  probe.statfs.mockReturnValue({ ...enough, ...change });
  expect(() => writerVolume("fixture")).toThrow();
});

it("测量失败、目录被替换或指向链接都不得继续", () => {
  probe.statfs.mockImplementationOnce(() => {
    throw new Error("EIO");
  });
  expect(() => writerVolume("fixture")).toThrow("EIO");
  for (const change of [{ ino: 3n }, { dev: 4n }, { isDirectory: () => false }]) {
    probe.lstat.mockReturnValueOnce(directory).mockReturnValueOnce({ ...directory, ...change });
    expect(() => writerVolume("fixture")).toThrow();
  }
});

it.runIf(process.platform === "linux")("Linux 临时目录实测只读且可用块与文件节点均可核实", async () => {
  const fs = await vi.importActual<typeof Fs>("node:fs");
  const folder = fs.mkdtempSync(join(tmpdir(), "nm-volume-"));
  try {
    probe.lstat.mockImplementation(fs.lstatSync);
    probe.statfs.mockImplementation(fs.statfsSync);
    const volume = writerVolume(folder);
    expect(volume.dev).toBe(fs.lstatSync(folder, { bigint: true }).dev);
    expect(volume.bsize).toBe(fs.statfsSync(folder, { bigint: true }).bsize);
    expect(volume.available).toBeGreaterThan(0n);
    expect(volume.freeNodes).toBeGreaterThan(0n);
    expect(fs.readdirSync(folder)).toEqual([]);
  } finally {
    fs.rmdirSync(folder);
  }
});
