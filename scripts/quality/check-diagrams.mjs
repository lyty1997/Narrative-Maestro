/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：统一验证 Archify 固定集成、三联产物新鲜度与 docs 内全部 PlantUML 图的真实编译。
 */

import { readFileSync } from "node:fs";
import { relative, resolve } from "node:path";
import {
  assertDocumentedArtifacts,
  assertPreview,
  assertTrustedArtifact,
  assertVendoredArchify,
  createDiagramTempDir,
  errorMessage,
  findDiagramSpecs,
  parseReceipt,
  relativePath,
  removeDiagramTempDir,
  ROOT,
  runArchify,
  tempArtifactPath
} from "./lib/archify.mjs";
import { compilePlantumlToSvg, findAllPlantumlBlocks, resolvePlantumlJar } from "./lib/plantuml.mjs";

/**
 * @param {unknown} value
 * @returns {value is Record<string, unknown>}
 */
function isRecord(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * @param {Record<string, unknown>} receipt
 * @returns {boolean}
 */
function isShowcasePass(receipt) {
  const validation = receipt["validation"];
  return (
    isRecord(validation) &&
    validation["checksPassed"] === 9 &&
    validation["checkCount"] === 9 &&
    validation["errors"] === 0 &&
    validation["warnings"] === 0
  );
}

/** @type {string[]} */
const errors = assertVendoredArchify();
const doctor = runArchify(["doctor"]);
if (doctor.error || doctor.status !== 0) {
  errors.push(
    `Archify doctor 失败：\n${[doctor.stdout, doctor.stderr, doctor.error?.message]
      .filter(Boolean)
      .join("\n")}`
  );
}

/** @type {ReturnType<typeof findDiagramSpecs>} */
let specs = [];
try {
  specs = findDiagramSpecs();
  errors.push(...assertDocumentedArtifacts(specs));
} catch (error) {
  errors.push(errorMessage(error));
}

const tempRoot = createDiagramTempDir("narrative-maestro-archify-check-");
try {
  for (const spec of specs) {
    const tempOutput = tempArtifactPath(tempRoot, spec);
    try {
      const receipt = parseReceipt(
        runArchify(["deliver", spec.type, spec.path, tempOutput, "--quality", "showcase", "--json"]),
        `${relativePath(spec.path)} showcase 校验`
      );
      if (!isShowcasePass(receipt)) {
        errors.push(`${relativePath(spec.path)} 未取得 9/9、0 error、0 warning 的 showcase 回执。`);
      }

      const committedArtifactErrors = assertTrustedArtifact(spec);
      errors.push(...committedArtifactErrors);
      errors.push(...assertTrustedArtifact(spec, tempOutput));
      if (committedArtifactErrors.length === 0) {
        errors.push(...assertPreview(spec));
        if (readFileSync(tempOutput).compare(readFileSync(spec.outputPath)) !== 0) {
          errors.push(`${relativePath(spec.outputPath)} 已漂移；运行 pnpm gen:diagrams 刷新。`);
        }
      }
    } catch (error) {
      errors.push(errorMessage(error));
    }
  }
} finally {
  removeDiagramTempDir(tempRoot);
}

let plantumlCount = 0;
try {
  const jobs = findAllPlantumlBlocks(resolve(ROOT, "docs"));
  plantumlCount = jobs.length;
  if (jobs.length > 0) {
    const jar = resolvePlantumlJar(ROOT);
    if (!jar) {
      errors.push(
        `发现 ${jobs.length} 个 PlantUML 图，但找不到 plantuml.jar；` + "请设置 PUML_JAR 或 PLANTUML_JAR。"
      );
    } else {
      for (const job of jobs) {
        const compiled = compilePlantumlToSvg(jar, job.text);
        if (!compiled.ok) {
          const markdownPath = relative(ROOT, job.path).replaceAll("\\", "/");
          errors.push(`${markdownPath}:${job.line}: PlantUML 编译失败\n${compiled.error}`);
        }
      }
    }
  }
} catch (error) {
  errors.push(errorMessage(error));
}

if (errors.length > 0) {
  console.error(`Diagram checks failed (${errors.length}):`);
  for (const error of errors) console.error(`- ${error}`);
  process.exit(1);
}

console.log(
  `Diagram checks passed (${specs.length} Archify source(s), ` +
    `${plantumlCount} PlantUML block(s); Archify offline/pinned, all compiled artifacts valid).`
);
