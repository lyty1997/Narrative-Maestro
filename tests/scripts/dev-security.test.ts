/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：验证开发环境端口与敏感文件安全的成功、失败与安全边界。
 */

import { spawnSync } from "node:child_process";
import {
  chmodSync,
  cpSync,
  lstatSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

const ENV_HELPER = path.join(process.cwd(), "scripts/lib/env-file.sh");
const COMPOSE_FILE = path.join(process.cwd(), "deploy/docker-compose.dev.yml");
const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function fixture(): { dir: string; envFile: string; example: string } {
  const dir = mkdtempSync(path.join(tmpdir(), "nm-env-security-"));
  tempDirs.push(dir);
  const envFile = path.join(dir, ".env");
  const example = path.join(dir, ".env.example");
  writeFileSync(example, "GITEA_ADMIN_TOKEN=\nSAFE_KEY=original\n", { mode: 0o644 });
  return { dir, envFile, example };
}

function runHelper(script: string, args: readonly string[]) {
  return spawnSync("bash", ["-c", script, "nm-env-test", ENV_HELPER, ...args], {
    encoding: "utf8"
  });
}

describe("dev compose 默认暴露面", () => {
  it("所有 host 端口都显式绑定 127.0.0.1", () => {
    const lines = readFileSync(COMPOSE_FILE, "utf8").split("\n");
    const mappings: string[] = [];
    let portsIndent: number | undefined;
    for (const line of lines) {
      const trimmed = line.trim();
      const indent = line.length - line.trimStart().length;
      if (trimmed === "ports:") {
        portsIndent = indent;
        continue;
      }
      if (portsIndent === undefined) continue;
      if (trimmed.length > 0 && indent <= portsIndent) {
        portsIndent = undefined;
        continue;
      }
      if (trimmed.startsWith("- ")) mappings.push(trimmed.slice(2).replaceAll('"', ""));
    }

    expect(mappings).toHaveLength(6);
    expect(mappings.every((mapping) => mapping.startsWith("127.0.0.1:"))).toBe(true);
  });

  it("Valkey 固定 96mb + noeviction，且容器禁用额外 swap", () => {
    const compose = readFileSync(COMPOSE_FILE, "utf8");
    expect(compose).toMatch(/--maxmemory\s*\n\s*- 96mb/);
    expect(compose).toMatch(/--maxmemory-policy\s*\n\s*- noeviction/);
    expect(compose).toMatch(/mem_limit: 160m/);
    expect(compose).toMatch(/memswap_limit: 160m/);
  });
});

describe(".env owner-only 生命周期", () => {
  it.each(["README.md", "docs/user-guide.md"])("%s 的试用命令只使用当前用户独占的普通文件", (manual) => {
    const command = [...readFileSync(manual, "utf8").matchAll(/```bash\n([\s\S]*?)```/gu)]
      .map((match) => match[1])
      .find((block) => /^\s*pnpm dev\s*$/mu.test(block ?? ""));
    if (command === undefined) throw new Error("缺少试用启动示例");
    const { dir, envFile } = fixture();
    mkdirSync(path.join(dir, "scripts/lib"), { recursive: true });
    cpSync(ENV_HELPER, path.join(dir, "scripts/lib/env-file.sh"));
    writeFileSync(
      path.join(dir, "pnpm"),
      '#!/bin/sh\n[ "$1" = dev ] && [ "$TRIAL_FIXTURE" = loaded ] && echo launched\n',
      { mode: 0o700 }
    );
    const launch = () =>
      spawnSync("bash", ["-c", command], {
        cwd: dir,
        encoding: "utf8",
        env: { ...process.env, PATH: `${dir}:${process.env["PATH"] ?? ""}` }
      });
    writeFileSync(envFile, "TRIAL_FIXTURE=loaded\n", { mode: 0o600 });
    expect(launch()).toMatchObject({ status: 0, stdout: "launched\n" });
    chmodSync(envFile, 0o664);
    expect.soft(launch()).toMatchObject({ status: 1, stdout: "" });
    rmSync(envFile);
    writeFileSync(path.join(dir, "target"), "TRIAL_FIXTURE=loaded\n", { mode: 0o600 });
    symlinkSync("target", envFile);
    expect(launch()).toMatchObject({ status: 1, stdout: "" });
  });

  it("在含空格、# 和 ? 的工作区通过真实 Node 加载 TypeScript 测试入口", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "nm db #?-"));
    tempDirs.push(dir);
    mkdirSync(path.join(dir, "scripts/lib"), { recursive: true });
    cpSync("scripts/test-db.sh", path.join(dir, "scripts/test-db.sh"));
    cpSync(ENV_HELPER, path.join(dir, "scripts/lib/env-file.sh"));
    writeFileSync(path.join(dir, "package.json"), '{"type":"module"}');
    writeFileSync(path.join(dir, ".env"), "", { mode: 0o600 });
    writeFileSync(
      path.join(dir, "scripts/test-db-runner.ts"),
      'const loaded: string = "loaded"; console.log(loaded);'
    );
    const result = spawnSync("bash", ["scripts/test-db.sh"], { cwd: dir, encoding: "utf8" });
    expect(result.error).toBeUndefined();
    expect(result.status).toBe(0);
    expect(result.stdout.trim()).toBe("loaded");
  });
  it.each([0o644, 0o664, 0o600])("专用容量入口在 source 前检查权限 %i", (mode) => {
    const { envFile } = fixture();
    writeFileSync(envFile, "exit 23\n");
    chmodSync(envFile, mode);
    const result = spawnSync("bash", ["scripts/test-db.sh"], {
      encoding: "utf8",
      env: {
        ...process.env,
        NM_TEST_GLOBAL_CONNECTION_LIMIT: "1",
        NM_TEST_CAPACITY_ENV_FILE: envFile
      }
    });
    expect(result.error).toBeUndefined();
    expect(result.status).toBe(mode === 0o600 ? 23 : 1);
    expect(statSync(envFile).mode & 0o777).toBe(mode);
  });
  it("umask 002 下首次创建及 token 原子更新后都保持 0600，且不输出 token", () => {
    const { dir, envFile, example } = fixture();
    const token = "dummy-secret-token";
    const result = runHelper(
      `set -euo pipefail
source "$1"
umask 002
ensure_private_env_file "$2" "$3"
update_env_var_secure "$2" GITEA_ADMIN_TOKEN "$4"`,
      [envFile, example, token]
    );

    expect(result.status).toBe(0);
    expect(statSync(envFile).mode & 0o777).toBe(0o600);
    expect(readFileSync(envFile, "utf8")).toContain(`GITEA_ADMIN_TOKEN=${token}\n`);
    expect(readdirSync(dir).filter((name) => name.startsWith(".env.tmp."))).toEqual([]);
    expect(`${result.stdout}${result.stderr}`).not.toContain(token);
  });

  it.each([0o644, 0o664])("准备入口仅收紧他人只读的权限，模式 %i", (mode) => {
    const { envFile, example } = fixture();
    writeFileSync(envFile, "SAFE_KEY=existing\n", { mode: 0o664 });
    chmodSync(envFile, mode);
    const result = runHelper(
      `set -euo pipefail
source "$1"
ensure_private_env_file "$2" "$3"
source_private_env_file "$2"`,
      [envFile, example]
    );

    expect(result.status).toBe(mode === 0o644 ? 0 : 1);
    expect(statSync(envFile).mode & 0o777).toBe(mode === 0o644 ? 0o600 : mode);
  });

  it("写回配置前再次验证输入，不能把已变为他人可写的内容重新保存为私有文件", () => {
    const { envFile } = fixture();
    const original = "SAFE_KEY=original\n";
    writeFileSync(envFile, original, { mode: 0o600 });
    chmodSync(envFile, 0o664);
    const result = runHelper('source "$1" && update_env_var_secure "$2" SAFE_KEY changed', [envFile]);
    expect(result.status).not.toBe(0);
    expect(readFileSync(envFile, "utf8")).toBe(original);
    expect(statSync(envFile).mode & 0o777).toBe(0o664);
  });

  it("拒绝 symlink .env，不跟随 chmod/source", () => {
    const { dir, envFile, example } = fixture();
    const target = path.join(dir, "target");
    writeFileSync(target, "SAFE_KEY=target\n", { mode: 0o644 });
    symlinkSync(target, envFile);
    const result = runHelper(
      `set -euo pipefail
source "$1"
ensure_private_env_file "$2" "$3"`,
      [envFile, example]
    );

    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("拒绝使用符号链接");
    expect(lstatSync(envFile).isSymbolicLink()).toBe(true);
    expect(statSync(target).mode & 0o777).toBe(0o644);
  });
});
