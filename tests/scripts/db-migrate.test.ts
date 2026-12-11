/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：验证迁移 runner 对账本失败、空账本与重复执行的 fail-closed 和幂等语义。
 */

import { spawnSync } from "node:child_process";
import { chmodSync, cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

const SOURCE_SCRIPT = path.join(process.cwd(), "scripts/db-migrate.sh");
const SOURCE_ENV_HELPER = path.join(process.cwd(), "scripts/lib/env-file.sh");
const tempDirs: string[] = [];

interface FixtureOptions {
  readonly queryStatus: number;
  readonly ledgerOutput?: string;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function makeFixture(options: FixtureOptions) {
  const root = mkdtempSync(path.join(tmpdir(), "nm-db-migrate-"));
  tempDirs.push(root);
  const scriptsDir = path.join(root, "scripts");
  const scriptsLibDir = path.join(scriptsDir, "lib");
  const migrationsDir = path.join(root, "packages/core/migrations");
  const binDir = path.join(root, "bin");
  mkdirSync(scriptsDir, { recursive: true });
  mkdirSync(scriptsLibDir, { recursive: true });
  mkdirSync(migrationsDir, { recursive: true });
  mkdirSync(binDir, { recursive: true });

  const migratePath = path.join(scriptsDir, "db-migrate.sh");
  cpSync(SOURCE_SCRIPT, migratePath);
  cpSync(SOURCE_ENV_HELPER, path.join(scriptsLibDir, "env-file.sh"));
  cpSync("scripts/lib/migration-psql.sh", path.join(scriptsLibDir, "migration-psql.sh"));
  writeFileSync(path.join(root, ".env.example"), "POSTGRES_USER=narrative\nPOSTGRES_DB=fixture\n");
  writeFileSync(path.join(migrationsDir, "0001_fixture.sql"), "CREATE TABLE fixture_marker(id integer);\n");
  writeFileSync(path.join(migrationsDir, "0001_fixture.down.sql"), "DROP TABLE IF EXISTS fixture_marker;\n");

  const sqlLog = path.join(root, "sql.log");
  const dockerPath = path.join(binDir, "docker");
  writeFileSync(
    dockerPath,
    [
      "#!/usr/bin/env bash",
      "set -euo pipefail",
      'input="$(cat)"',
      'printf "%s\\n%s\\n---\\n" "$*" "$input" >> "$FAKE_SQL_LOG"',
      'if [[ " $* " == *" -tAX "* ]]; then',
      '  if [[ "$FAKE_QUERY_STATUS" -ne 0 ]]; then',
      '    echo "fake ledger query failed" >&2',
      '    exit "$FAKE_QUERY_STATUS"',
      "  fi",
      '  printf "%s" "$FAKE_LEDGER_OUTPUT"',
      "fi",
      ""
    ].join("\n")
  );
  chmodSync(dockerPath, 0o755);

  return {
    sqlLog,
    run: () =>
      spawnSync("bash", [migratePath], {
        cwd: root,
        encoding: "utf8",
        env: {
          ...process.env,
          FAKE_LEDGER_OUTPUT: options.ledgerOutput ?? "",
          FAKE_QUERY_STATUS: String(options.queryStatus),
          FAKE_SQL_LOG: sqlLog,
          PATH: binDir + ":" + (process.env["PATH"] ?? "")
        }
      })
  };
}

describe("db-migrate", () => {
  it("账本查询失败时立即 fail-closed，绝不把 migration SQL 送入数据库", () => {
    const fixture = makeFixture({ queryStatus: 42 });
    const result = fixture.run();

    expect(result.error).toBeUndefined();
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("fake ledger query failed");
    expect(result.stderr).toContain("读取迁移账本失败，无法安全迁移");
    expect(result.stdout).not.toContain("应用迁移");
    expect(readFileSync(fixture.sqlLog, "utf8")).not.toContain("CREATE TABLE fixture_marker");
  });

  it("查询成功且账本为空时才应用 migration 并原子写账本", () => {
    const fixture = makeFixture({ queryStatus: 0 });
    const result = fixture.run();
    const sql = readFileSync(fixture.sqlLog, "utf8");

    expect(result.error).toBeUndefined();
    expect(result.status).toBe(0);
    expect(result.stderr).toBe("");
    expect(result.stdout).toContain("应用迁移：0001_fixture");
    expect(result.stdout).toContain("新应用 1，跳过 0，账本共 1 条");
    expect(sql).toContain("CREATE TABLE fixture_marker");
    expect(sql).toContain("INSERT INTO nm_meta.schema_migrations");
    expect(sql).toMatch(
      /--command=BEGIN --file=-[^\n]*\nCREATE TABLE fixture_marker[^]*INSERT INTO nm_meta.schema_migrations[^\n]*\nCOMMIT;/u
    );
  });

  it("账本已有版本时重复 migrate 只跳过，不重放 migration", () => {
    const fixture = makeFixture({ queryStatus: 0, ledgerOutput: "0001_fixture\n" });
    const result = fixture.run();
    const sql = readFileSync(fixture.sqlLog, "utf8");

    expect(result.error).toBeUndefined();
    expect(result.status).toBe(0);
    expect(result.stderr).toBe("");
    expect(result.stdout).toContain("跳过（已应用）：0001_fixture");
    expect(result.stdout).toContain("新应用 0，跳过 1，账本共 1 条");
    expect(sql).not.toContain("CREATE TABLE fixture_marker");
    expect(sql).not.toContain("INSERT INTO nm_meta.schema_migrations");
  });
});
