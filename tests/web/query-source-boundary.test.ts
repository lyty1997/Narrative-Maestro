/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：静态守卫 Web production code 不在 query-key 工厂外手写 React Query key 数组。
 */

import { globSync, readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

describe("query key source ownership", () => {
  it("app/src 中不存在 queryKey: [...] 旁路", () => {
    const files = [
      ...globSync("apps/web/app/**/*.{ts,tsx}"),
      ...globSync("apps/web/src/**/*.{ts,tsx}")
    ].filter((file) => !file.endsWith("/src/api/query-keys.ts"));
    const violations = files.filter((file) => /\bqueryKey\s*:\s*\[/u.test(readFileSync(file, "utf8")));
    expect(violations).toEqual([]);
  });

  it("Project list/detail feature 不建立 Zustand/entity mirror 或直接写 query cache", () => {
    const sources = [
      "apps/web/src/features/projects/api.ts",
      "apps/web/src/features/projects/use-project-list.ts",
      "apps/web/src/features/workspace/api.ts",
      "apps/web/src/features/workspace/use-project-detail.ts"
    ].map((file) => readFileSync(file, "utf8"));
    expect(sources.join("\n")).not.toMatch(
      /(?:zustand|workspace-ui-store|setQueryData|setQueriesData|useState)/u
    );
  });
});
