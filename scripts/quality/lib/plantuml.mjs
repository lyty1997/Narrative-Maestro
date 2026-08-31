/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：提取 docs 内 PlantUML 围栏并通过固定 jar 执行 fail-fast SVG 编译。
 */

import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { listFiles, readText } from "./files.mjs";

/**
 * @typedef {Readonly<{
 *   text: string;
 *   line: number;
 * }>} PlantumlBlock
 */

/**
 * @typedef {Readonly<{
 *   path: string;
 *   text: string;
 *   line: number;
 * }>} PlantumlJob
 */

/**
 * @typedef {Readonly<{
 *   ok: true;
 *   svg: string;
 * }> | Readonly<{
 *   ok: false;
 *   error: string;
 * }>} PlantumlCompileResult
 */

/**
 * @param {string} markdownPath
 * @returns {PlantumlBlock[]}
 */
export function findPlantumlBlocks(markdownPath) {
  const lines = readText(markdownPath).split(/\r?\n/);
  /** @type {PlantumlBlock[]} */
  const blocks = [];
  let inBlock = false;
  /** @type {string[]} */
  let current = [];
  let startLine = 0;

  for (const [index, line] of lines.entries()) {
    if (!inBlock && /^\s*```plantuml\s*$/.test(line)) {
      inBlock = true;
      current = [];
      startLine = index + 1;
      continue;
    }
    if (inBlock && /^\s*```\s*$/.test(line)) {
      blocks.push({ text: current.join("\n"), line: startLine });
      inBlock = false;
      continue;
    }
    if (inBlock) {
      current.push(line);
    }
  }

  if (inBlock) {
    throw new Error(`${markdownPath}:${startLine} 的 PlantUML 围栏没有闭合。`);
  }
  return blocks;
}

/**
 * @param {string} docsRoot
 * @returns {PlantumlJob[]}
 */
export function findAllPlantumlBlocks(docsRoot) {
  /** @type {PlantumlJob[]} */
  const jobs = [];
  for (const path of listFiles(docsRoot, (candidate) => candidate.endsWith(".md"))) {
    for (const block of findPlantumlBlocks(path)) {
      jobs.push({ path, ...block });
    }
  }
  return jobs;
}

/**
 * @param {string} root
 * @returns {string | null}
 */
export function resolvePlantumlJar(root) {
  const candidates = [
    process.env["PUML_JAR"],
    process.env["PLANTUML_JAR"],
    resolve(root, "tools/plantuml.jar"),
    resolve(root, "tools/plantuml-1.2026.1.jar")
  ];
  for (const candidate of candidates) {
    if (candidate && existsSync(candidate) && statSync(candidate).isFile()) {
      return resolve(candidate);
    }
  }
  return null;
}

/**
 * @param {string} jar
 * @param {string} source
 * @returns {PlantumlCompileResult}
 */
export function compilePlantumlToSvg(jar, source) {
  const tempRoot = mkdtempSync(join(tmpdir(), "narrative-maestro-plantuml-"));
  const sourcePath = resolve(tempRoot, "diagram.puml");
  const outputDir = resolve(tempRoot, "out");
  const outputPath = resolve(outputDir, "diagram.svg");
  try {
    mkdirSync(outputDir);
    writeFileSync(sourcePath, `${source}\n`, "utf8");
    const result = spawnSync(
      "java",
      ["-jar", jar, "--stop-on-error", "--svg", "--output-dir", outputDir, sourcePath],
      {
        encoding: "utf8",
        maxBuffer: 32 * 1024 * 1024,
        timeout: 60_000,
        windowsHide: true
      }
    );

    if (result.error) {
      return { ok: false, error: `无法执行 Java/PlantUML：${result.error.message}` };
    }
    if (result.status !== 0) {
      const details = [(result.stdout ?? "").trim(), (result.stderr ?? "").trim()].filter(Boolean).join("\n");
      return {
        ok: false,
        error: details || `PlantUML exit=${String(result.status)} signal=${String(result.signal)}`
      };
    }
    if (!existsSync(outputPath) || statSync(outputPath).size === 0) {
      return { ok: false, error: "PlantUML 退出 0，但没有生成非空 SVG。" };
    }
    const svg = readFileSync(outputPath, "utf8");
    if (!/<svg\b/i.test(svg)) {
      return { ok: false, error: "PlantUML 产物不是 SVG。" };
    }
    return { ok: true, svg };
  } finally {
    rmSync(tempRoot, { recursive: true, force: true });
  }
}
