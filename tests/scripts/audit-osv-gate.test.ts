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

interface AdvisoryFixture {
  readonly packageName: string;
  readonly id: string;
  readonly label?: string;
  readonly maxSeverity?: string | number;
}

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

function reportWith(...advisories: readonly AdvisoryFixture[]) {
  return {
    results: [
      {
        packages: advisories.map(({ packageName, id, label, maxSeverity }) => ({
          package: { name: packageName },
          groups: maxSeverity === undefined ? [] : [{ ids: [id], max_severity: maxSeverity }],
          vulnerabilities: [
            {
              id,
              ...(label === undefined ? {} : { database_specific: { severity: label } })
            }
          ]
        }))
      }
    ]
  };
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

  it.each(["LOW", "MODERATE"])("%s advisory 放行并列出跟进项", (label) => {
    const result = runGate(
      reportWith({ packageName: "ordinary-package", id: `GHSA-${label.toLowerCase()}`, label })
    );

    expect(result.status).toBe(0);
    expect(result.stdout).toContain(`ordinary-package GHSA-${label.toLowerCase()}`);
    expect(result.stdout).toContain("门禁通过");
  });

  it.each(["HIGH", "CRITICAL"])("%s advisory 阻断并列出漏洞", (label) => {
    const result = runGate(
      reportWith({ packageName: "vulnerable-package", id: `GHSA-${label.toLowerCase()}`, label })
    );

    expect(result.status).toBe(1);
    expect(result.stderr).toContain("存在 high+ 漏洞");
    expect(result.stderr).toContain(`vulnerable-package GHSA-${label.toLowerCase()}`);
    expect(result.stdout).not.toContain("门禁通过");
  });

  it("混合 MODERATE 与 UNKNOWN advisory 时逐条 fail-closed", () => {
    const result = runGate(
      reportWith(
        { packageName: "ordinary-package", id: "GHSA-moderate", label: "MODERATE" },
        { packageName: "malicious-package", id: "MAL-2026-0001" }
      )
    );

    expect(result.status).toBe(1);
    expect(result.stdout).toContain("MODERATE 1");
    expect(result.stdout).toContain("UNKNOWN 1");
    expect(result.stdout).toContain("ordinary-package GHSA-moderate");
    expect(result.stderr).toContain("1 条无法分级的漏洞");
    expect(result.stderr).toContain("malicious-package MAL-2026-0001");
    expect(result.stdout).not.toContain("门禁通过");
  });

  it("全部 advisory 均 UNKNOWN 时 fail-closed 并列出每一项", () => {
    const result = runGate(
      reportWith(
        { packageName: "malicious-a", id: "MAL-2026-0002" },
        { packageName: "malicious-b", id: "MAL-2026-0003" }
      )
    );

    expect(result.status).toBe(1);
    expect(result.stderr).toContain("2 条无法分级的漏洞");
    expect(result.stderr).toContain("malicious-a MAL-2026-0002");
    expect(result.stderr).toContain("malicious-b MAL-2026-0003");
  });

  it("无 GHSA 标签时回退 CVSS 分级", () => {
    const result = runGate(
      reportWith({ packageName: "cvss-package", id: "OSV-2026-0001", maxSeverity: 8.1 })
    );

    expect(result.status).toBe(1);
    expect(result.stderr).toContain("cvss-package OSV-2026-0001");
  });

  it("GHSA 标签优先于更高的 CVSS 聚合分", () => {
    const result = runGate(
      reportWith({
        packageName: "label-priority-package",
        id: "GHSA-label-priority",
        label: "MODERATE",
        maxSeverity: 9.8
      })
    );

    expect(result.status).toBe(0);
    expect(result.stdout).toContain("MODERATE 1");
    expect(result.stdout).toContain("CRITICAL 0");
  });
});
