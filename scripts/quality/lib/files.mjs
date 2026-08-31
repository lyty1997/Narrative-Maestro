/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：提供文档图表门禁使用的仓库路径、文本读取与确定性文件遍历能力。
 */

import { readdirSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

/** @returns {string} */
export function projectRoot() {
  return resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
}

/**
 * @param {string} path
 * @returns {string}
 */
export function readText(path) {
  return readFileSync(path, "utf8");
}

/**
 * @param {string} path
 * @returns {unknown}
 */
export function readJson(path) {
  return JSON.parse(readText(path));
}

/**
 * @param {string} root
 * @param {(path: string) => boolean} [predicate]
 * @returns {string[]}
 */
export function listFiles(root, predicate = () => true) {
  /** @type {string[]} */
  const files = [];
  const ignoredDirectories = new Set([
    ".git",
    "node_modules",
    ".next",
    "dist",
    "build",
    "coverage",
    ".venv",
    "venv",
    "__pycache__"
  ]);

  /** @param {string} directory */
  function walk(directory) {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      if (entry.isDirectory()) {
        if (!ignoredDirectories.has(entry.name)) {
          walk(resolve(directory, entry.name));
        }
        continue;
      }

      const path = resolve(directory, entry.name);
      if (entry.isFile() && predicate(path)) {
        files.push(path);
      }
    }
  }

  walk(root);
  return files.sort();
}
