/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：验证数据库全链回滚脚本的成功、失败与安全边界。
 */

import { spawnSync } from "node:child_process";
import { chmodSync, cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

const SOURCE_SCRIPT = path.join(process.cwd(), "scripts/db-rollback.sh");
const SOURCE_ENV_HELPER = path.join(process.cwd(), "scripts/lib/env-file.sh");
const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function makeFixture(queryStatus: number) {
  const root = mkdtempSync(path.join(tmpdir(), "nm-db-rollback-"));
  tempDirs.push(root);
  const scriptsDir = path.join(root, "scripts");
  const scriptsLibDir = path.join(scriptsDir, "lib");
  const binDir = path.join(root, "bin");
  mkdirSync(scriptsDir);
  mkdirSync(scriptsLibDir);
  mkdirSync(binDir);
  const rollbackPath = path.join(scriptsDir, "db-rollback.sh");
  cpSync(SOURCE_SCRIPT, rollbackPath);
  cpSync(SOURCE_ENV_HELPER, path.join(scriptsLibDir, "env-file.sh"));
  cpSync("scripts/lib/migration-psql.sh", path.join(scriptsLibDir, "migration-psql.sh"));
  writeFileSync(path.join(root, ".env.example"), "POSTGRES_USER=narrative\nPOSTGRES_DB=narrative_maestro\n");

  const dockerPath = path.join(binDir, "docker");
  writeFileSync(
    dockerPath,
    `#!/usr/bin/env bash
set -euo pipefail
cat >/dev/null
if [[ " $* " == *" -tAX "* ]]; then
  if [[ "\${FAKE_QUERY_STATUS}" -ne 0 ]]; then
    echo "fake ledger query failed" >&2
    exit "\${FAKE_QUERY_STATUS}"
  fi
fi
`
  );
  chmodSync(dockerPath, 0o755);

  return {
    root,
    run: () =>
      spawnSync("bash", [rollbackPath], {
        cwd: root,
        encoding: "utf8",
        env: {
          ...process.env,
          FAKE_QUERY_STATUS: String(queryStatus),
          PATH: `${binDir}:${process.env["PATH"] ?? ""}`
        }
      })
  };
}

describe("db-rollback", () => {
  it("账本查询失败时 fail-closed，不得误报空账本", () => {
    const result = makeFixture(42).run();

    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("fake ledger query failed");
    expect(result.stderr).toContain("读取迁移账本失败");
    expect(result.stdout).not.toContain("账本为空");
  });

  it("账本查询成功且无数据时才正常 no-op", () => {
    const result = makeFixture(0).run();

    expect(result.status).toBe(0);
    expect(result.stderr).toBe("");
    expect(result.stdout).toContain("账本为空，无已应用迁移可回滚");
  });
});
