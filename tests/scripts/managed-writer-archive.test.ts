/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：用真实临时归档验证微秒保留、条数与字节独立边界和原子替换失败状态。
 */
import { createHash } from "node:crypto";
import fs, { readFileSync, type PathLike } from "node:fs";
import type * as Fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { writerInstance } from "../../scripts/cross-machine/dedicated.ts";
import { loadHistory, saveHistory } from "../../scripts/cross-machine/removal-history.ts";
import { archiveBytes } from "../../scripts/cross-machine/managed-writer-capacity.ts";

const fault = vi.hoisted(() => ({ phase: "" }));
vi.mock("node:fs", async (load) => {
  const actual = await load<typeof Fs>();
  return {
    ...actual,
    readFileSync: vi.fn(actual.readFileSync),
    writeFileSync(...args: Parameters<typeof Fs.writeFileSync>) {
      if (fault.phase === "write") {
        actual.writeFileSync(args[0], "partial", args[2]);
        throw new Error("ENOSPC");
      }
      actual.writeFileSync(...args);
    },
    renameSync(before: PathLike, after: PathLike) {
      if (fault.phase === "rename") throw new Error("EIO");
      actual.renameSync(before, after);
    },
    fsyncSync(fd: number) {
      if (fault.phase === "flush" && actual.fstatSync(fd).isDirectory()) throw new Error("EIO");
      actual.fsyncSync(fd);
    }
  };
});
const run = "a".repeat(24);
const sha = (body: unknown) => createHash("sha256").update(JSON.stringify(body)).digest("hex");
function fixture(count: number) {
  const dir = fs.mkdtempSync(join(tmpdir(), "nm-history-"));
  onTestFinished(() => {
    fault.phase = "";
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const file = join(dir, "disabled-devices.json");
  const rows = Array.from({ length: count + 2 }, (_, n) => ({
    deviceId: "01953a00-0000-7051-8800-" + String(n).padStart(12, "0"),
    fingerprint: "SHA256:" + n.toString(16).padStart(42, "A") + "A",
    created: "2026-12-13T12:34:56.123456Z",
    disabled: "2026-12-13T12:34:56.523456Z"
  }));
  const prior = { machine: writerInstance, run: "b".repeat(24), rows: rows.slice(0, count) };
  const old = JSON.stringify({ ...prior, sha256: sha(prior) });
  fs.writeFileSync(file, old, { flag: "wx", mode: 0o600, flush: true });
  const previous = loadHistory(dir, writerInstance);
  const expected = sha(rows.map(({ deviceId, fingerprint }) => ({ deviceId, fingerprint })));
  const save = () => {
    saveHistory(dir, writerInstance, run, previous, [...rows].reverse(), expected);
  };
  return { dir, file, old, rows, temp: file + "." + run, save };
}

describe.runIf(process.platform === "linux")("禁用归档实盘", () => {
  it.each([8192, 8193])("双设备退役后 %i 行，条数与字节分别裁决", (count) => {
    const f = fixture(count - 2);
    if (count === 8192) {
      f.save();
      const raw = fs.readFileSync(f.file);
      const actual = loadHistory(f.dir, writerInstance);
      expect(raw.length).toBe(1638568);
      expect(archiveBytes(f.rows)).toBe(raw.length);
      expect(actual?.run).toBe(run);
      expect(sha(actual?.rows)).toBe(sha(f.rows));
      expect(fs.statSync(f.file).mode & 0o777).toBe(0o600);
    } else {
      expect(f.save).toThrow();
      expect(() => archiveBytes(f.rows)).toThrow();
      expect(fs.readFileSync(f.file, "utf8") === f.old).toBe(true);
    }
    expect(fs.existsSync(f.temp)).toBe(false);
  });

  it.each([2097152, 2097153])("归档原件 %i 字节，超限在读取正文前拒绝", (bytes) => {
    // 当前规范格式先触及条数上限。填充空白只用于区分读前限额和读后的规范性校验。
    const f = fixture(1);
    fs.writeFileSync(f.file, f.old.padEnd(bytes, " "));
    vi.mocked(readFileSync).mockClear();
    expect(() => loadHistory(f.dir, writerInstance)).toThrow();
    expect(readFileSync).toHaveBeenCalledTimes(bytes === 2097152 ? 1 : 0);
    expect(fs.statSync(f.file).size).toBe(bytes);
  });

  it.each(["write", "rename", "flush", "collision", "created", "disabled"] as const)(
    "故障 %s 不签收，区分原件未换与目录刷盘未确认",
    (phase) => {
      const f = fixture(3);
      const prior = f.rows[0];
      if (!prior) throw new Error("missing row");
      if (phase === "created" || phase === "disabled") prior[phase] = prior[phase].replace("456Z", "457Z");
      if (phase === "collision") fs.writeFileSync(f.temp, "interrupted", { flag: "wx", mode: 0o600 });
      fault.phase = phase;
      expect(f.save).toThrow();
      fault.phase = "";
      const next = loadHistory(f.dir, writerInstance);
      if (phase === "flush") {
        expect(next?.run).toBe(run);
        expect(next?.rows).toEqual(f.rows);
      } else {
        expect(fs.readFileSync(f.file, "utf8")).toBe(f.old);
      }
      expect(fs.existsSync(f.temp)).toBe(["write", "rename", "collision"].includes(phase));
      if (phase === "write" || phase === "collision") {
        expect(fs.readFileSync(f.temp, "utf8")).toBe(phase === "write" ? "partial" : "interrupted");
      }
    }
  );
});
