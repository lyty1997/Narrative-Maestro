/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：封装 Archify 固定版本、双 Agent 入口、图表三联产物与离线完整性门禁。
 */

import { existsSync, lstatSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { basename, dirname, join, relative, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { listFiles, projectRoot, readJson } from "./files.mjs";

/** @typedef {"architecture" | "workflow" | "sequence" | "dataflow" | "lifecycle"} DiagramType */

/**
 * @typedef {Readonly<{
 *   path: string;
 *   type: DiagramType;
 *   source: Readonly<Record<string, unknown>>;
 *   outputPath: string;
 *   previewPath: string;
 * }>} DiagramSpec
 */

/** @typedef {import("node:child_process").SpawnSyncReturns<string>} TextSpawnResult */

export const ROOT = projectRoot();
export const ARCHIFY_ROOT = resolve(ROOT, ".claude/skills/archify");
export const ARCHIFY_CLI = resolve(ARCHIFY_ROOT, "bin/archify.mjs");
export const CLAUDE_SKILL_ENTRY = resolve(ARCHIFY_ROOT, "SKILL.md");
export const CODEX_SKILL_ENTRY = resolve(ROOT, ".agents/skills/archify/SKILL.md");
export const CODEX_SKILL_METADATA = resolve(ROOT, ".agents/skills/archify/agents/openai.yaml");
export const DIAGRAM_DIR = resolve(ROOT, "docs/diagrams");
/** @type {readonly DiagramType[]} */
export const DIAGRAM_TYPES = Object.freeze(["architecture", "workflow", "sequence", "dataflow", "lifecycle"]);

const TYPE_PATTERN = DIAGRAM_TYPES.join("|");
const SPEC_PATTERN = new RegExp(`\\.(${TYPE_PATTERN})\\.json$`);
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const MAX_CANVAS_PIXELS = 16 * 1024 * 1024;
const REMOTE_RESOURCE_PATTERN =
  /<(?:link|script|img|source|iframe|object)\b[^>]*(?:href|src|srcset|data)\s*=\s*["']https?:\/\//i;
const CODEX_CANONICAL_REFERENCE = "../../../.claude/skills/archify/SKILL.md";

/**
 * @param {unknown} value
 * @returns {value is Record<string, unknown>}
 */
function isRecord(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * @param {unknown} value
 * @param {string} label
 * @returns {Record<string, unknown>}
 */
function requireRecord(value, label) {
  if (!isRecord(value)) {
    throw new Error(`${label} 必须是 JSON object。`);
  }
  return value;
}

/**
 * @param {Record<string, unknown>} record
 * @param {...string} keys
 * @returns {unknown}
 */
function nestedValue(record, ...keys) {
  /** @type {unknown} */
  let current = record;
  for (const key of keys) {
    if (!isRecord(current)) return undefined;
    current = current[key];
  }
  return current;
}

/**
 * @param {unknown} value
 * @returns {value is DiagramType}
 */
function isDiagramType(value) {
  return typeof value === "string" && DIAGRAM_TYPES.includes(/** @type {DiagramType} */ (value));
}

/**
 * @param {unknown} error
 * @returns {string}
 */
export function errorMessage(error) {
  return error instanceof Error ? error.message : String(error);
}

/**
 * @param {string} path
 * @returns {string}
 */
export function relativePath(path) {
  return relative(ROOT, path).replaceAll("\\", "/");
}

/**
 * @param {string} path
 * @param {string} label
 * @param {string[]} errors
 * @returns {string | null}
 */
function readRegularRepositoryFile(path, label, errors) {
  if (existsSync(path)) {
    if (!lstatSync(path).isFile()) {
      errors.push(`${label} 必须是普通文件，避免跨平台 checkout 丢失原生发现能力。`);
      return null;
    }
    return readFileSync(path, "utf8");
  }

  // 托管环境可能把 .agents 挂载为只读技能视图；此时从 Git 索引验证待提交入口。
  const repositoryPath = relativePath(path);
  const staged = spawnSync("git", ["ls-files", "--stage", "--", repositoryPath], {
    cwd: ROOT,
    encoding: "utf8",
    windowsHide: true
  });
  const stagedMatch = staged.stdout?.trim().match(/^(\d{6}) [a-f0-9]+ \d+\t/);
  if (staged.error || staged.status !== 0 || !stagedMatch) {
    errors.push(`缺少${label}：${repositoryPath}`);
    return null;
  }
  if (stagedMatch[1] !== "100644") {
    errors.push(`${label} 的 Git 模式必须为 100644，实际为 ${String(stagedMatch[1])}。`);
    return null;
  }

  const indexed = spawnSync("git", ["show", `:${repositoryPath}`], {
    cwd: ROOT,
    encoding: "utf8",
    maxBuffer: 1024 * 1024,
    windowsHide: true
  });
  if (indexed.error || indexed.status !== 0) {
    errors.push(`无法从 Git 索引读取${label}：${repositoryPath}`);
    return null;
  }
  return indexed.stdout;
}

/**
 * @param {Record<string, unknown>} contract
 * @param {string[]} errors
 */
function assertSkillEntrypoints(contract, errors) {
  const expected = [
    ["skill_entrypoints", "claude", "path", ".claude/skills/archify/SKILL.md"],
    ["skill_entrypoints", "claude", "mode", "canonical"],
    ["skill_entrypoints", "codex", "path", ".agents/skills/archify/SKILL.md"],
    ["skill_entrypoints", "codex", "metadata_path", ".agents/skills/archify/agents/openai.yaml"],
    ["skill_entrypoints", "codex", "mode", "bridge"],
    ["skill_entrypoints", "codex", "target", ".claude/skills/archify/SKILL.md"]
  ];
  if (contract["schema_version"] !== 2) {
    errors.push("docs/contracts/archify.json 的 schema_version 必须为 2。");
  }
  for (const [first, second, third, expectedValue] of expected) {
    if (
      first === undefined ||
      second === undefined ||
      third === undefined ||
      nestedValue(contract, first, second, third) !== expectedValue
    ) {
      errors.push(`Archify Agent 入口契约无效：${String(first)}.${String(second)}.${String(third)}。`);
    }
  }

  if (!existsSync(CLAUDE_SKILL_ENTRY)) {
    errors.push(`缺少 Claude Archify Skill 入口：${relativePath(CLAUDE_SKILL_ENTRY)}`);
  }

  const codexSkill = readRegularRepositoryFile(CODEX_SKILL_ENTRY, "Codex Archify Skill 入口", errors);
  if (codexSkill) {
    if (!/^name:\s*archify\s*$/m.test(codexSkill)) {
      errors.push("Codex Archify Skill 入口必须声明 name: archify。");
    }
    if (!codexSkill.includes(CODEX_CANONICAL_REFERENCE)) {
      errors.push("Codex Archify Skill 入口没有指向唯一 canonical 实现。");
    }
    if (!/\bRead\b[^\r\n]*\bcompletely\b/i.test(codexSkill)) {
      errors.push("Codex Archify Skill 入口必须要求完整读取 canonical Skill。");
    }
    if (!codexSkill.includes("Viewer-native **Export → PNG**")) {
      errors.push("Codex Archify Skill 入口未继承 canonical PNG 约束。");
    }
    if (!codexSkill.includes("PlantUML coexistence")) {
      errors.push("Codex Archify Skill 入口未继承 PlantUML 并存边界。");
    }
  }

  if (resolve(dirname(CODEX_SKILL_ENTRY), CODEX_CANONICAL_REFERENCE) !== CLAUDE_SKILL_ENTRY) {
    errors.push("Codex Archify Skill 的 canonical 相对路径解析错误。");
  }

  const metadata = readRegularRepositoryFile(CODEX_SKILL_METADATA, "Codex Archify Skill UI 元数据", errors);
  if (metadata) {
    if (!/^\s*display_name:\s*["']Archify["']\s*$/m.test(metadata)) {
      errors.push("Codex Archify UI 元数据缺少 display_name: Archify。");
    }
    if (!/^\s*default_prompt:\s*["'][^"']*\$archify\b[^"']*["']\s*$/m.test(metadata)) {
      errors.push("Codex Archify default_prompt 必须显式提及 $archify。");
    }
  }
}

/** @returns {DiagramSpec[]} */
export function findDiagramSpecs() {
  if (!existsSync(DIAGRAM_DIR)) return [];
  return listFiles(DIAGRAM_DIR, (path) => SPEC_PATTERN.test(path)).map(readDiagramSpec);
}

/**
 * @param {string} path
 * @returns {DiagramSpec}
 */
export function readDiagramSpec(path) {
  const match = path.match(SPEC_PATTERN);
  const filenameType = match?.[1];
  if (!match || !isDiagramType(filenameType)) {
    throw new Error(`不是受支持的 Archify 图表源：${relativePath(path)}`);
  }

  let source;
  try {
    source = requireRecord(readJson(path), relativePath(path));
  } catch (error) {
    throw new Error(`${relativePath(path)} 不是合法 Typed JSON：${errorMessage(error)}`);
  }
  const meta = isRecord(source["meta"]) ? source["meta"] : {};
  if (source["diagram_type"] !== filenameType) {
    throw new Error(
      `${relativePath(path)} 的 diagram_type=${JSON.stringify(source["diagram_type"])}，` +
        `必须与文件后缀 ${filenameType} 一致。`
    );
  }
  if (meta["quality_profile"] !== "showcase") {
    throw new Error(`${relativePath(path)} 必须设置 meta.quality_profile="showcase"。`);
  }
  if (meta["locale"] !== "zh-CN" && meta["locale"] !== "en") {
    throw new Error(`${relativePath(path)} 必须显式设置 meta.locale="zh-CN" 或 "en"。`);
  }
  if (Object.hasOwn(meta, "output")) {
    throw new Error(`${relativePath(path)} 不得自定义 meta.output；产物路径由同名契约确定。`);
  }

  const stem = path.slice(0, -match[0].length);
  return {
    path,
    type: filenameType,
    source,
    outputPath: `${stem}.archify.html`,
    previewPath: `${stem}.archify.png`
  };
}

/**
 * @param {readonly string[]} args
 * @param {Readonly<{cwd?: string}>} [options]
 * @returns {TextSpawnResult}
 */
export function runArchify(args, options = {}) {
  return spawnSync(process.execPath, [ARCHIFY_CLI, ...args], {
    cwd: options.cwd ?? ROOT,
    encoding: "utf8",
    maxBuffer: 32 * 1024 * 1024,
    env: { ...process.env, ARCHIFY_UPDATE_CHECK_DISABLED: "1" },
    windowsHide: true
  });
}

/**
 * @param {TextSpawnResult} result
 * @param {string} label
 * @returns {Record<string, unknown>}
 */
export function parseReceipt(result, label) {
  if (result.error) {
    throw new Error(`${label} 无法启动：${result.error.message}`);
  }
  const stdout = result.stdout?.trim() ?? "";
  if (result.status !== 0) {
    const details = [stdout, result.stderr?.trim()].filter(Boolean).join("\n");
    throw new Error(`${label} 失败（exit ${String(result.status)}）：\n${details}`);
  }
  try {
    return requireRecord(JSON.parse(stdout), `${label} 回执`);
  } catch (error) {
    throw new Error(`${label} 没有返回合法 JSON 回执：${errorMessage(error)}\n${stdout}`);
  }
}

/** @returns {string[]} */
export function assertVendoredArchify() {
  /** @type {string[]} */
  const errors = [];
  const required = [
    ARCHIFY_CLI,
    CLAUDE_SKILL_ENTRY,
    resolve(ARCHIFY_ROOT, "LICENSE"),
    resolve(ARCHIFY_ROOT, "LOCAL_CHANGES.md"),
    resolve(ARCHIFY_ROOT, "assets/template.html")
  ];
  for (const path of required) {
    if (!existsSync(path)) errors.push(`缺少 vendored Archify 文件：${relativePath(path)}`);
  }
  if (errors.length > 0) return errors;

  try {
    const contract = requireRecord(readJson(resolve(ROOT, "docs/contracts/archify.json")), "Archify 契约");
    const packageJson = requireRecord(
      readJson(resolve(ARCHIFY_ROOT, "package.json")),
      "Archify package.json"
    );
    assertSkillEntrypoints(contract, errors);
    if (contract["vendored_path"] !== ".claude/skills/archify") {
      errors.push("Archify vendored_path 与实际目录不一致。");
    }
    if (nestedValue(contract, "upstream", "release") !== "v2.16.0") {
      errors.push("Archify 固定 release 必须为 v2.16.0。");
    }
    const commit = nestedValue(contract, "upstream", "commit");
    if (typeof commit !== "string" || !/^[a-f0-9]{40}$/.test(commit)) {
      errors.push("Archify 契约必须固定 40 位上游提交 SHA。");
    }
    if (nestedValue(contract, "upstream", "package_version") !== packageJson["version"]) {
      errors.push("Archify 契约 package_version 与 vendored package.json 不一致。");
    }
    const treeHash = vendoredTreeSha256();
    if (contract["vendored_tree_sha256"] !== treeHash) {
      errors.push(
        `Archify vendored 目录已漂移：契约=${JSON.stringify(contract["vendored_tree_sha256"])}，实际=${treeHash}。`
      );
    }
    if (contract["network_policy"] !== "disabled") {
      errors.push("Archify network_policy 必须为 disabled。");
    }
    if (contract["plantuml_coexistence"] !== true) {
      errors.push("Archify 契约必须显式保留 PlantUML coexistence。");
    }
    if (contract["diagram_source_policy"] !== "one-editable-source-per-illustration") {
      errors.push("Archify 契约必须禁止同一插图维护双份源码。");
    }
  } catch (error) {
    errors.push(`无法读取 Archify 固定版本契约：${errorMessage(error)}`);
  }

  for (const path of listFiles(ARCHIFY_ROOT, (candidate) => candidate.endsWith(".html"))) {
    if (REMOTE_RESOURCE_PATTERN.test(readFileSync(path, "utf8"))) {
      errors.push(`vendored Archify HTML 包含远程资源请求：${relativePath(path)}`);
    }
  }

  const skill = readFileSync(CLAUDE_SKILL_ENTRY, "utf8");
  if (!skill.includes("Do not run `scripts/check-update.mjs`")) {
    errors.push("Archify Skill 未保留自动更新检查禁用说明。");
  }
  if (!skill.includes("## PlantUML coexistence")) {
    errors.push("Archify Skill 未保留 PlantUML coexistence 规则。");
  }
  return errors;
}

/** @returns {string} */
export function vendoredTreeSha256() {
  const hash = createHash("sha256");
  for (const path of listFiles(ARCHIFY_ROOT)) {
    hash.update(relative(ARCHIFY_ROOT, path).replaceAll("\\", "/"));
    hash.update("\0");
    hash.update(readFileSync(path));
    hash.update("\0");
  }
  return hash.digest("hex");
}

/**
 * @param {DiagramSpec} spec
 * @param {string} [expectedPath]
 * @returns {string[]}
 */
export function assertTrustedArtifact(spec, expectedPath = spec.outputPath) {
  if (!existsSync(expectedPath)) return [`缺少交互产物：${relativePath(expectedPath)}`];
  if (statSync(expectedPath).size === 0) return [`交互产物为空：${relativePath(expectedPath)}`];
  if (REMOTE_RESOURCE_PATTERN.test(readFileSync(expectedPath, "utf8"))) {
    return [`交互产物包含远程资源请求：${relativePath(expectedPath)}`];
  }
  return [];
}

/**
 * @param {DiagramSpec} spec
 * @returns {string[]}
 */
export function assertPreview(spec) {
  if (!existsSync(spec.previewPath)) {
    return [`缺少 Markdown 静态预览：${relativePath(spec.previewPath)}`];
  }
  const bytes = readFileSync(spec.previewPath);
  if (bytes.length <= PNG_SIGNATURE.length || !bytes.subarray(0, 8).equals(PNG_SIGNATURE)) {
    return [`静态预览不是非空 PNG：${relativePath(spec.previewPath)}`];
  }
  const actual = pngDimensions(bytes);
  const expected = nativePngExpectation(readFileSync(spec.outputPath, "utf8"));
  if (actual.width !== expected.width || actual.height !== expected.height) {
    return [
      `${relativePath(spec.previewPath)} 尺寸为 ${actual.width}x${actual.height}，` +
        `Viewer 原生导出应为 ${expected.width}x${expected.height}。`
    ];
  }
  return [];
}

/**
 * @param {Buffer} bytes
 * @returns {Readonly<{width: number; height: number}>}
 */
export function pngDimensions(bytes) {
  if (bytes.length < 24 || !bytes.subarray(0, 8).equals(PNG_SIGNATURE)) {
    throw new Error("无法从非 PNG 字节读取 IHDR 尺寸。");
  }
  return { width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20) };
}

/**
 * @param {string} html
 * @returns {Readonly<{
 *   viewBoxWidth: number;
 *   viewBoxHeight: number;
 *   scale: number;
 *   width: number;
 *   height: number;
 * }>}
 */
export function nativePngExpectation(html) {
  const match = html.match(/<svg\b[^>]*\bviewBox=["']([^"']+)["']/i);
  const rawViewBox = match?.[1];
  if (!rawViewBox) throw new Error("交互 HTML 中缺少主 SVG viewBox。");
  const values = rawViewBox.trim().split(/\s+/).map(Number);
  const viewBoxWidth = values[2];
  const viewBoxHeight = values[3];
  if (
    values.length !== 4 ||
    viewBoxWidth === undefined ||
    viewBoxHeight === undefined ||
    values.some((value) => !Number.isFinite(value)) ||
    viewBoxWidth <= 0 ||
    viewBoxHeight <= 0
  ) {
    throw new Error(`主 SVG viewBox 无效：${JSON.stringify(rawViewBox)}`);
  }
  let scale = 1;
  for (let candidate = 4; candidate >= 1; candidate -= 1) {
    if (viewBoxWidth * candidate * viewBoxHeight * candidate <= MAX_CANVAS_PIXELS) {
      scale = candidate;
      break;
    }
  }
  return {
    viewBoxWidth,
    viewBoxHeight,
    scale,
    width: Math.trunc(viewBoxWidth * scale),
    height: Math.trunc(viewBoxHeight * scale)
  };
}

/**
 * @param {readonly DiagramSpec[]} specs
 * @returns {string[]}
 */
export function assertDocumentedArtifacts(specs) {
  const markdownText = listFiles(resolve(ROOT, "docs"), (path) => path.endsWith(".md"))
    .map((path) => readFileSync(path, "utf8"))
    .join("\n");
  /** @type {string[]} */
  const errors = [];
  for (const spec of specs) {
    for (const path of [spec.path, spec.outputPath, spec.previewPath]) {
      if (!markdownText.includes(basename(path))) {
        errors.push(`${relativePath(path)} 没有被任何 docs Markdown 引用。`);
      }
    }
  }
  return errors;
}

/**
 * @param {string} prefix
 * @returns {string}
 */
export function createDiagramTempDir(prefix) {
  return mkdtempSync(join(tmpdir(), prefix));
}

/** @param {string} path */
export function removeDiagramTempDir(path) {
  rmSync(path, { recursive: true, force: true });
}

/**
 * @param {string} tempRoot
 * @param {DiagramSpec} spec
 * @returns {string}
 */
export function tempArtifactPath(tempRoot, spec) {
  return resolve(tempRoot, basename(spec.outputPath));
}
