/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：验证OSV 依赖审计裁决的成功、失败与安全边界。
 */

import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

const SCRIPT = path.join(process.cwd(), "scripts/audit-osv-gate.mjs");
const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function runGate(report: unknown) {
  const dir = mkdtempSync(path.join(tmpdir(), "nm-osv-gate-"));
  tempDirs.push(dir);
  const reportPath = path.join(dir, "osv.json");
  writeFileSync(reportPath, JSON.stringify(report));
  return spawnSync(process.execPath, [SCRIPT, reportPath], { encoding: "utf8" });
}

describe("audit-osv-gate", () => {
  it("缺少顶层 results 数组时 fail-closed", () => {
    const result = runGate({ error: "scanner unavailable" });

    expect(result.status).toBe(1);
    expect(result.stderr).toContain("顶层 results 必须是数组");
    expect(result.stdout).not.toContain("门禁通过");
  });

  it("results 类型错误时 fail-closed", () => {
    const result = runGate({ results: null });

    expect(result.status).toBe(1);
    expect(result.stderr).toContain("顶层 results 必须是数组");
  });

  it("合法空 results 表示扫描成功且无漏洞", () => {
    const result = runGate({ results: [] });

    expect(result.status).toBe(0);
    expect(result.stdout).toContain("无 high/critical 漏洞");
  });
});
