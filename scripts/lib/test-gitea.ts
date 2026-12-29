/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：按 Vitest 选集分配 Gitea，并核对归属后回收中断留下的仓库和组织。
 */
import { relative } from "node:path";
import { createVitest, parseCLI } from "vitest/node";
import { z } from "zod";

const suites = ["chapter-publish-e2e", "writer-generate-e2e", "web-writer-pause-e2e"].map(
  (name) => `tests/db-integration/${name}.test.ts`
);

export async function needsTestGitea(args: readonly string[]): Promise<boolean> {
  if (args[0] === "--migration") return false;
  if (args[0] === "--runtime") return true;
  const { filter, options } = parseCLI(["vitest", "run", "--config", "vitest.db.config.ts", ...args]);
  // 与 Vitest CLI 一样合并配置文件的 exclude，并保留显式的行号过滤配置。
  const { exclude, ...config } = options;
  const ctx = await createVitest("test", {
    ...config,
    ...(exclude ? { cliExclude: exclude } : {}),
    includeTaskLocation: config.includeTaskLocation ?? filter.some((path) => path.includes(":"))
  });
  try {
    let specs = await ctx.getRelevantTestSpecifications(filter);
    if (ctx.config.shard) specs = await new ctx.config.sequence.sequencer(ctx).shard(specs);
    return specs.some((spec) => suites.includes(relative(process.cwd(), spec.moduleId)));
  } finally {
    await ctx.close();
  }
}

type Request = (path: string, method?: string) => Promise<Response>;
const orgSchema = z.object({
  id: z.number().int().positive(),
  username: z.string(),
  description: z.string()
});
const reposSchema = z.array(
  z.object({
    name: z
      .string()
      .regex(/^[A-Za-z0-9_.-]+$/u)
      .refine((name) => name !== "." && name !== ".."),
    owner: z.object({ id: z.number().int().positive(), login: z.string() })
  })
);

export async function removeTestOrg(org: string, marker: string, request: Request): Promise<void> {
  const path = `/orgs/${encodeURIComponent(org)}`;
  let expectedId: number | undefined;
  let previousPage = new Set<string>();
  for (;;) {
    const current = await request(path);
    if (current.status === 404) return;
    if (!current.ok) throw new Error(`核对测试 Gitea 组织失败：HTTP ${String(current.status)}`);
    const identity = orgSchema.parse(await current.json());
    if (
      identity.username !== org ||
      identity.description !== marker ||
      (expectedId !== undefined && expectedId !== identity.id)
    )
      throw new Error("测试 Gitea 组织归属不符，拒绝删除");
    expectedId = identity.id;
    const list = await request(`${path}/repos?page=1&limit=50`);
    if (!list.ok) throw new Error(`枚举测试仓库失败：HTTP ${String(list.status)}`);
    const repos = reposSchema.parse(await list.json());
    if (!repos.length) break;
    if (repos.some((repo) => previousPage.has(repo.name))) throw new Error("已删除的测试仓库仍可见");
    if (repos.some((repo) => repo.owner.id !== identity.id || repo.owner.login !== org))
      throw new Error("测试仓库归属不符，拒绝删除");
    for (const repo of repos) {
      const removed = await request(
        `/repos/${encodeURIComponent(org)}/${encodeURIComponent(repo.name)}`,
        "DELETE"
      );
      if (!removed.ok && removed.status !== 404)
        throw new Error(`删除测试仓库失败：HTTP ${String(removed.status)}`);
    }
    // 删除会改变分页边界，始终重新枚举第一页。
    previousPage = new Set(repos.map((repo) => repo.name));
  }
  const removed = await request(path, "DELETE");
  if (!removed.ok && removed.status !== 404)
    throw new Error(`删除测试 Gitea 组织失败：HTTP ${String(removed.status)}`);
  if ((await request(path)).status !== 404) throw new Error("测试 Gitea 组织删除后仍可见");
}
