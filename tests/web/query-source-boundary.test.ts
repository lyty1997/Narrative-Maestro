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
});
