/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：静态守卫共享展示层不持有请求、缓存或 feature 专属动作实现。
 */

import { readFileSync } from "node:fs";

import { globSync } from "node:fs";
import { describe, expect, it } from "vitest";

const PRESENTATION_FILES = [
  "apps/web/src/api/errors.ts",
  "apps/web/src/api/statuses.ts",
  ...globSync("apps/web/src/ui/*.{ts,tsx}")
];

describe("presentation source ownership", () => {
  it("不 import QueryClient、transport 或 feature 模块，也不直接发请求", () => {
    const violations: string[] = [];
    for (const file of PRESENTATION_FILES) {
      const source = readFileSync(file, "utf8");
      const importSources = [...source.matchAll(/\bfrom\s+["']([^"']+)["']/gu)].map(
        (match) => match[1] ?? ""
      );
      if (
        importSources.some(
          (importSource) =>
            importSource.includes("@tanstack") ||
            importSource.includes("/features/") ||
            importSource.endsWith("/client.ts") ||
            importSource.endsWith("/query-cache.ts")
        ) ||
        /\bQueryClient\b/u.test(source) ||
        /\bfetch\s*\(/u.test(source) ||
        /\bmutationFn\b/u.test(source)
      ) {
        violations.push(file);
      }
    }
    expect(violations).toEqual([]);
  });

  it("conflict 基元源码不内建覆盖、重试或合并动作标签", () => {
    const source = readFileSync("apps/web/src/ui/conflict-dialog.tsx", "utf8");
    expect(source).not.toMatch(/覆盖|重试|合并/u);
  });

  it("conflict 快照用滚动视口约束展示高度，不截断完整文本", () => {
    const source = readFileSync("apps/web/src/ui/conflict-dialog.tsx", "utf8");
    const styles = readFileSync("apps/web/src/ui/app-state.module.css", "utf8");
    const snapshotViewport = /\.snapshot pre,[\s\S]*?\.snapshot p\s*\{([\s\S]*?)\}/u.exec(styles)?.[1];

    expect(source).not.toMatch(/content\.length\s*(?:<=|<)\s*\d{2,}/u);
    expect(snapshotViewport).toContain("max-height: 210px");
    expect(snapshotViewport).toContain("overflow: auto");
  });
});
