#!/usr/bin/env node

/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：扫描一方源码与文档中的裸 NUL 字节，防止文本文件被 Git 误判为二进制。
 */

import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { basename, extname, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const SOURCE_AND_DOC_EXTENSIONS = new Set([
  ".bash",
  ".cjs",
  ".css",
  ".cts",
  ".env",
  ".gql",
  ".graphql",
  ".htm",
  ".html",
  ".js",
  ".json",
  ".jsonc",
  ".jsx",
  ".md",
  ".mdx",
  ".mjs",
  ".mts",
  ".prisma",
  ".scss",
  ".sh",
  ".sql",
  ".toml",
  ".ts",
  ".tsx",
  ".txt",
  ".xml",
  ".yaml",
  ".yml",
  ".zsh"
]);

const SOURCE_AND_DOC_BASENAMES = new Set([
  ".dockerignore",
  ".gitattributes",
  ".gitignore",
  ".npmrc",
  ".prettierignore",
  "Dockerfile",
  "LICENSE",
  "Makefile"
]);

// 这些目录是外部导入资产；只排除明确边界，不能用“检测到二进制就跳过”掩盖一方源码里的裸 NUL。
const EXCLUDED_PATH_PREFIXES = [".claude/skills/", "third_party/", "vendor/"];

/**
 * @typedef {Readonly<{ path: string; offset: number }>} NulFinding
 */

/**
 * @param {string} filePath
 * @returns {boolean}
 */
export function isFirstPartySourceOrDoc(filePath) {
  const normalized = filePath.replaceAll("\\", "/").replace(/^\.\//, "");
  if (EXCLUDED_PATH_PREFIXES.some((prefix) => normalized.startsWith(prefix))) return false;
  if (normalized.startsWith(".husky/")) return true;

  const name = basename(normalized);
  if (name === ".env" || name.startsWith(".env.")) return true;
  return SOURCE_AND_DOC_BASENAMES.has(name) || SOURCE_AND_DOC_EXTENSIONS.has(extname(name).toLowerCase());
}

/**
 * @param {string} repoRoot
 * @param {readonly string[]} relativePaths
 * @returns {NulFinding[]}
 */
export function findNulBytes(repoRoot, relativePaths) {
  /** @type {NulFinding[]} */
  const findings = [];
  for (const filePath of relativePaths) {
    if (!isFirstPartySourceOrDoc(filePath)) continue;
    const absolutePath = resolve(repoRoot, filePath);
    if (!existsSync(absolutePath)) continue;
    const offset = readFileSync(absolutePath).indexOf(0);
    if (offset >= 0) findings.push({ path: filePath, offset });
  }
  return findings;
}

/**
 * 同时读取 tracked 与未忽略的 untracked 文件，使新文件在首次 git add 前也受门禁约束。
 *
 * @param {string} repoRoot
 * @returns {string[]}
 */
function listRepositoryFiles(repoRoot) {
  const output = execFileSync(
    "git",
    ["-C", repoRoot, "ls-files", "--cached", "--others", "--exclude-standard", "-z"],
    { encoding: "buffer" }
  );
  return output
    .toString("utf8")
    .split("\u0000")
    .filter((filePath) => filePath.length > 0);
}

/**
 * @param {string} [repoRoot]
 * @returns {NulFinding[]}
 */
export function scanTrackedSourceAndDocs(repoRoot = process.cwd()) {
  return findNulBytes(repoRoot, listRepositoryFiles(repoRoot));
}

const cliEntry = process.argv[1];
if (cliEntry !== undefined && pathToFileURL(resolve(cliEntry)).href === import.meta.url) {
  try {
    const findings = scanTrackedSourceAndDocs();
    if (findings.length === 0) {
      console.log("✅ 一方源码与文档未发现裸 NUL 字节。");
    } else {
      console.error("❌ 一方源码或文档包含裸 NUL 字节：");
      for (const finding of findings) console.error(`  ${finding.path}（byte offset ${finding.offset}）`);
      process.exitCode = 1;
    }
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    console.error(`❌ 裸 NUL 扫描无法完成：${detail}`);
    process.exitCode = 1;
  }
}
