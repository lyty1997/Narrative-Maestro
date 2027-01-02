/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：核对 Vitest 的实际文件、完整用例标识及执行状态，单独列明需要其他环境的证据。
 */
import { z } from "zod";
import { matrices, type RequiredSuite } from "./required-cases.ts";

export const profile = z.enum(["unit", "integration", "db", "windows", "m06"]);
const report = z.object({
  success: z.literal(true),
  testResults: z.array(
    z.object({
      name: z.string(),
      status: z.string(),
      assertionResults: z.array(z.object({ fullName: z.string(), status: z.string() }))
    })
  )
});

export function requireMatrix(raw: unknown, target: keyof typeof matrices = "db"): string[] {
  const parsed = report.safeParse(raw);
  if (!parsed.success) throw Error("Vitest 报告缺失、无效或未成功");
  const expected: Record<string, RequiredSuite> = matrices[profile.parse(target)];
  const separate: string[] = [];
  for (const [file, suite] of Object.entries(expected)) {
    const path = "tests/" + file + ".test.ts";
    const matches = parsed.data.testResults.filter(({ name }) => {
      const normalized = name.replaceAll("\\", "/");
      return normalized === path || normalized.endsWith("/" + path);
    });
    const row = matches[0];
    if (matches.length !== 1 || row?.status !== "passed" || row.assertionResults.length < suite.minimum)
      throw Error("必测文件缺失、重复、未通过或用例不足 " + path);
    const counts = new Map<string, number>();
    for (const { fullName, status } of row.assertionResults) {
      counts.set(fullName, (counts.get(fullName) ?? 0) + 1);
      if (status === "passed") continue;
      if (status === "skipped" && fullName === suite.separate) {
        separate.push(fullName);
        continue;
      }
      throw Error("必测文件存在未通过或未执行的用例 " + path);
    }
    for (const name of suite.names) {
      if (counts.get(name) !== 1) throw Error("关键用例缺失或重复 " + path + " " + name);
    }
  }
  return separate;
}
