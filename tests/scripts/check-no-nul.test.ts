/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：验证裸 NUL 仓库门禁会扫描一方文本、排除外部或二进制资产并覆盖真实工作区。
 */

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import {
  findNulBytes,
  isFirstPartySourceOrDoc,
  scanTrackedSourceAndDocs
} from "../../scripts/check-no-nul.mjs";

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function makeTempRepo(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "nm-no-nul-"));
  tempDirs.push(dir);
  mkdirSync(path.join(dir, "src"), { recursive: true });
  return dir;
}

describe("check-no-nul", () => {
  it("源码中的转义文本保持合法，真实 0x00 会报告准确文件与 offset", () => {
    const root = makeTempRepo();
    const safe = 'const separator = "\\u0000";\n';
    const badPrefix = Buffer.from('const broken = "');
    writeFileSync(path.join(root, "src/safe.ts"), safe);
    writeFileSync(
      path.join(root, "src/bad.ts"),
      Buffer.concat([badPrefix, Buffer.from([0]), Buffer.from('";\n')])
    );

    expect(findNulBytes(root, ["src/safe.ts", "src/bad.ts"])).toEqual([
      { path: "src/bad.ts", offset: badPrefix.length }
    ]);
  });

  it("只选择一方源码与文档，明确排除二进制扩展及外部资产目录", () => {
    expect(isFirstPartySourceOrDoc("packages/core/src/service.ts")).toBe(true);
    expect(isFirstPartySourceOrDoc("docs/spec.md")).toBe(true);
    expect(isFirstPartySourceOrDoc(".husky/pre-commit")).toBe(true);
    expect(isFirstPartySourceOrDoc("assets/logo.png")).toBe(false);
    expect(isFirstPartySourceOrDoc("vendor/generated.ts")).toBe(false);
    expect(isFirstPartySourceOrDoc(".claude/skills/external/SKILL.md")).toBe(false);
  });

  it("真实仓库当前所有 tracked 与未忽略的一方文本均无裸 NUL", () => {
    expect(scanTrackedSourceAndDocs(process.cwd())).toEqual([]);
  });
});
