/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：交付 Archify 图并收集四档桌面证据，随后通过 Viewer 原生链路刷新文档 PNG。
 */

import { copyFileSync } from "node:fs";
import { basename, resolve } from "node:path";
import {
  assertVendoredArchify,
  createDiagramTempDir,
  errorMessage,
  findDiagramSpecs,
  parseReceipt,
  relativePath,
  runArchify
} from "./lib/archify.mjs";
import { exportNativePng } from "./lib/archify-native-export.mjs";

/**
 * @param {unknown} value
 * @returns {value is Record<string, unknown>}
 */
function isRecord(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * @param {Record<string, unknown>} receipt
 * @returns {string}
 */
function artifactHashPrefix(receipt) {
  const artifact = receipt["artifact"];
  const sha = isRecord(artifact) ? artifact["sha256"] : undefined;
  return typeof sha === "string" ? sha.slice(0, 12) : "unknown";
}

const integrationErrors = assertVendoredArchify();
if (integrationErrors.length > 0) {
  console.error("Archify 集成契约无效：");
  for (const error of integrationErrors) console.error(`- ${error}`);
  process.exit(1);
}

const requested = new Set(process.argv.slice(2));
const allSpecs = findDiagramSpecs();
const specs =
  requested.size === 0
    ? allSpecs
    : allSpecs.filter((spec) => requested.has(basename(spec.path)) || requested.has(relativePath(spec.path)));

if (specs.length === 0) {
  console.error("没有与参数匹配的 Archify Typed JSON 图表源。");
  process.exit(1);
}

const evidenceRoot = createDiagramTempDir("narrative-maestro-archify-review-");
/** @type {string[]} */
const failures = [];

for (const spec of specs) {
  try {
    const delivered = parseReceipt(
      runArchify(["deliver", spec.type, spec.path, spec.outputPath, "--quality", "showcase", "--json"]),
      `${relativePath(spec.path)} 交付`
    );

    const evidenceArtifact = resolve(evidenceRoot, basename(spec.outputPath));
    copyFileSync(spec.outputPath, evidenceArtifact);
    const visual = parseReceipt(
      runArchify(["visual-check", evidenceArtifact, "--json"]),
      `${relativePath(spec.path)} 视觉检查`
    );
    if (visual["status"] !== "pass") {
      throw new Error(`${relativePath(spec.path)} 的 visual-check status=${String(visual["status"])}。`);
    }

    const nativeExportPath = evidenceArtifact.replace(/\.html$/, ".native.png");
    const nativeExport = await exportNativePng({
      artifactPath: evidenceArtifact,
      outputPath: nativeExportPath,
      theme: "light"
    });
    copyFileSync(nativeExportPath, spec.previewPath);
    console.log(
      `- ${relativePath(spec.path)}：9/9，四档桌面无溢出；` +
        `Viewer 原生 PNG ${nativeExport.width}x${nativeExport.height} ` +
        `(×${nativeExport.scale}, canonical=true) 已刷新为 ${relativePath(spec.previewPath)}；` +
        `html ${artifactHashPrefix(delivered)}`
    );
  } catch (error) {
    failures.push(errorMessage(error));
  }
}

console.log(`视觉证据保留在 ${evidenceRoot}`);
console.log("必须人工查看深浅主题截图与 *.native.png 后，才能报告 visual_review: passed。");

if (failures.length > 0) {
  console.error(`Diagram visual review failed (${failures.length}):`);
  for (const failure of failures) console.error(`- ${failure}`);
  process.exit(1);
}
