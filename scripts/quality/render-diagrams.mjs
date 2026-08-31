/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：从 docs/diagrams 内全部 Archify Typed JSON 原子生成或刷新交互 HTML。
 */

import {
  assertVendoredArchify,
  errorMessage,
  findDiagramSpecs,
  parseReceipt,
  relativePath,
  runArchify
} from "./lib/archify.mjs";

const integrationErrors = assertVendoredArchify();
if (integrationErrors.length > 0) {
  console.error("Archify 集成契约无效：");
  for (const error of integrationErrors) console.error(`- ${error}`);
  process.exit(1);
}

let specs;
try {
  specs = findDiagramSpecs();
} catch (error) {
  console.error(errorMessage(error));
  process.exit(1);
}

if (specs.length === 0) {
  console.log("Archify 集成有效；当前尚无 docs/diagrams Typed JSON，无需生成 HTML。");
  process.exit(0);
}

/** @type {string[]} */
const generated = [];
for (const spec of specs) {
  parseReceipt(
    runArchify(["deliver", spec.type, spec.path, spec.outputPath, "--quality", "showcase", "--json"]),
    `${relativePath(spec.path)} 交付`
  );
  generated.push(relativePath(spec.outputPath));
}

console.log(`已原子生成 ${generated.length} 个 Archify 交互产物：`);
for (const path of generated) console.log(`- ${path}`);
