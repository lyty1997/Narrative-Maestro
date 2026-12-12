/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：验证旧审核迁移测试脚本只清理确由自身创建的隔离数据库。
 */
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { assertTestDirectoryAvailable, cleanupTestDirectory } from "../../scripts/lib/test-directories.mjs";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function fixture() {
  const root = mkdtempSync(path.join(tmpdir(), "nm-0019-runner-test-"));
  dirs.push(root);
  for (const dir of ["scripts/lib", "deploy", "bin"]) mkdirSync(path.join(root, dir), { recursive: true });
  cpSync(
    path.join(process.cwd(), "scripts/test-migration-0019.sh"),
    path.join(root, "scripts/test-migration-0019.sh")
  );
  cpSync(
    path.join(process.cwd(), "scripts/test-migration-runner.sh"),
    path.join(root, "scripts/test-migration-runner.sh")
  );
  cpSync(path.join(process.cwd(), "scripts/lib/env-file.sh"), path.join(root, "scripts/lib/env-file.sh"));
  cpSync("scripts/lib/test-database-target.ts", path.join(root, "scripts/lib/test-database-target.ts"));
  cpSync("scripts/lib/migration-psql.sh", path.join(root, "scripts/lib/migration-psql.sh"));
  cpSync(
    path.join(process.cwd(), "scripts/lib/test-migration-roles.sh"),
    path.join(root, "scripts/lib/test-migration-roles.sh")
  );
  writeFileSync(path.join(root, "deploy/docker-compose.dev.yml"), "services: {}\n");
  const envFile =
    "POSTGRES_USER=narrative\nPOSTGRES_DB=first\nDATABASE_URL=postgresql://narrative:b@127.0.0.1/fixture\nPOSTGRES_DB=fixture\n";
  writeFileSync(path.join(root, ".env"), envFile, { mode: 0o600 });
  writeFileSync(path.join(root, ".env.example"), envFile, { mode: 0o600 });
  const log = path.join(root, "docker.log");
  const docker = path.join(root, "bin/docker");
  writeFileSync(
    docker,
    `#!/bin/sh
printf "%s\\n" "$*" >> "$FAKE_DOCKER_LOG"
case "$*" in *pg_control_system*) printf "test-cluster|2\\n";; esac
case " $* " in *" -v maintenance="*)
  sql="$(cat)"
  printf "%s\\n" "$sql" >> "$FAKE_DOCKER_LOG"
  case "$sql" in *"CREATE DATABASE"*) ;; *) exit 0;; esac
  for dir in "$TMPDIR"/nm-migration-0019.*; do
    if [ -f "$dir/.env" ]; then cp "$dir/.env" "$TMPDIR/captured.env"; fi
  done
  if [ -n "$FAKE_OWNER_DIRECTORY" ]; then
    printf foreign > "$FAKE_OWNER_DIRECTORY/.nm-test-owner"
    printf keep > "$FAKE_OWNER_DIRECTORY/sentinel"
  fi
  exit 42;;
esac
`
  );
  chmodSync(docker, 0o755);
  return {
    root,
    log,
    run: (
      allow: string,
      extraEnv: Partial<NodeJS.ProcessEnv> = {},
      script = "scripts/test-migration-0019.sh"
    ) =>
      spawnSync("bash", [script], {
        cwd: root,
        encoding: "utf8",
        env: {
          ...process.env,
          NM_ISOLATED_DB_TEST: allow,
          NM_MIGRATION_TEST_CANONICAL: "1",
          CI: "true",
          GITHUB_ACTIONS: "true",
          FAKE_DOCKER_LOG: log,
          TMPDIR: root,
          POSTGRES_DB: "fixture",
          POSTGRES_USER: "narrative",
          DATABASE_URL: "postgresql://narrative:b@127.0.0.1/nm_test_abcdef0123456789abcdef01",
          PATH: `${path.join(root, "bin")}:${process.env["PATH"] ?? ""}`,
          ...extraEnv
        }
      })
  };
}

describe("0019 迁移测试资源所有权", () => {
  it("没有隔离声明时不调用 Docker", () => {
    const item = fixture();
    const result = item.run("0");
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("只可对隔离 CI 实例");
  });

  it("同会话校验后建库失败时保留可能同名的既有数据库", () => {
    const item = fixture();
    const result = item.run("1", { PGPORT: "15432" });
    expect(result.error).toBeUndefined();
    expect(result.status).not.toBe(0);
    const calls = readFileSync(item.log, "utf8");
    expect(calls).toMatch(
      /current_database\(\) = :'maintenance'[\s\S]+identity mismatch[\s\S]+CREATE DATABASE/u
    );
    expect(calls).not.toContain("DROP DATABASE");
    const fixtureEnv = readFileSync(path.join(item.root, "captured.env"), "utf8");
    const database = /-v db=(nm_mig_0019_[a-f0-9]{24})/u.exec(calls)?.[1];
    expect(database).toBeDefined();
    expect(fixtureEnv.trim().split("\n")).toEqual([
      "POSTGRES_USER=narrative",
      `POSTGRES_DB=${database}`,
      `DATABASE_URL=postgresql://narrative:b@127.0.0.1:15432/${database}`
    ]);
    expect(readdirSync(item.root).filter((name) => name.startsWith("nm-migration-0019."))).toEqual([]);
  });

  it("受管目录已存在时保留原目录和内容", () => {
    const item = fixture();
    const id = "abcdef0123456789abcdef01";
    const existing = path.join(item.root, `nm-migration-0019-${id}`);
    mkdirSync(existing);
    writeFileSync(path.join(existing, "sentinel"), "existing data");
    const result = item.run("1", {
      NM_MIGRATION_TEST_MANAGED: "1",
      NM_TEST_APP_ROLE: `nm_test_app_${id}`,
      NM_TEST_SYSTEM_ROLE: `nm_test_sys_${id}`,
      NM_TEST_CLUSTER_ID: "test-cluster"
    });
    expect(result.status).not.toBe(0);
    expect(readFileSync(path.join(existing, "sentinel"), "utf8")).toBe("existing data");
  });

  it("创建后的目录归属标记变化时拒绝删除", () => {
    const item = fixture();
    const id = "abcdef0123456789abcdef01";
    const directory = path.join(item.root, `nm-migration-0019-${id}`);
    const result = item.run("1", {
      NM_MIGRATION_TEST_MANAGED: "1",
      NM_TEST_APP_ROLE: `nm_test_app_${id}`,
      NM_TEST_SYSTEM_ROLE: `nm_test_sys_${id}`,
      NM_TEST_CLUSTER_ID: "test-cluster",
      FAKE_OWNER_DIRECTORY: directory
    });
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("测试目录归属不符，拒绝清理");
    expect(readFileSync(path.join(directory, "sentinel"), "utf8")).toBe("keep");
  });

  it("迁移 runner 同样核验目录归属后才删除", () => {
    const item = fixture();
    const id = "abcdef0123456789abcdef01";
    const directory = path.join(item.root, `nm-migration-runner-${id}`);
    const result = item.run(
      "1",
      {
        NM_MIGRATION_TEST_MANAGED: "1",
        NM_TEST_APP_ROLE: `nm_test_app_${id}`,
        NM_TEST_SYSTEM_ROLE: `nm_test_sys_${id}`,
        NM_TEST_CLUSTER_ID: "test-cluster",
        FAKE_OWNER_DIRECTORY: directory
      },
      "scripts/test-migration-runner.sh"
    );
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("测试目录归属不符，拒绝清理");
    expect(readFileSync(path.join(directory, "sentinel"), "utf8")).toBe("keep");
  });

  it("监督者和运行时仅清理归属一致的真实目录，拒绝已有路径和符号链接", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "nm-owned-directory-test-"));
    dirs.push(root);
    const directory = path.join(root, "owned");
    await expect(assertTestDirectoryAvailable(directory)).resolves.toBeUndefined();
    mkdirSync(directory);
    writeFileSync(path.join(directory, ".nm-test-owner"), "owner");
    writeFileSync(path.join(directory, "sentinel"), "keep");
    await expect(assertTestDirectoryAvailable(directory)).rejects.toThrow("测试目录已存在");
    await expect(cleanupTestDirectory(directory, "other")).rejects.toThrow("归属不符");
    expect(readFileSync(path.join(directory, "sentinel"), "utf8")).toBe("keep");
    const link = path.join(root, "link");
    symlinkSync(directory, link, "dir");
    await expect(cleanupTestDirectory(link, "owner")).rejects.toThrow("类型不符");
    expect(existsSync(path.join(directory, "sentinel"))).toBe(true);
    await cleanupTestDirectory(directory, "owner");
    expect(existsSync(directory)).toBe(false);
    await expect(cleanupTestDirectory(directory, "owner")).resolves.toBeUndefined();
  });
});
