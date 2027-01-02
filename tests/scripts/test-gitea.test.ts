/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：验证数据库选集的外部依赖及中断后 Gitea 组织回收。
 */
import { describe, expect, it } from "vitest";
import { needsTestGitea, removeTestOrg } from "../../scripts/lib/test-gitea.ts";

describe("Gitea 测试资源", () => {
  it("按 Vitest 的实际文件过滤器识别写仓选集", async () => {
    expect(await needsTestGitea(["outline-schema.test.ts", "-t", "chapter-publish-e2e"])).toBe(false);
    expect(await needsTestGitea(["--migration", "0019"])).toBe(false);
    expect(await needsTestGitea(["--exclude", "**/*-e2e.test.ts"])).toBe(false);
    for (const args of [
      [],
      ["-t", "outline"],
      ["CHAPTER-PUBLISH-E2E"],
      ["web-writer-pause-e2e.test.ts"],
      ["tests/db-integration/writer-generate-e2e.test.ts:35"],
      ["--exclude", "**/writer-generate-e2e.test.ts"],
      ["outline-schema", "writer-generate"]
    ])
      expect(await needsTestGitea(args)).toBe(true);
  });

  it.each(["owned", "foreign-org", "foreign-repo", "replaced"] as const)(
    "按实际归属清理多页仓库：%s",
    async (mode) => {
      const names = new Set(["one", "two", "three"]);
      let exists = true;
      const deleted: string[] = [];
      const org = "nmtestfixture";
      const orgPath = `/orgs/${org}`;
      const respond = (path: string, method = "GET"): Response => {
        if (method === "DELETE") {
          if (path === orgPath) {
            if (names.size) return new Response(null, { status: 422 });
            exists = false;
          } else {
            const name = path.split("/").at(-1) ?? "";
            if (!names.delete(name)) throw new Error("请求指向未知仓库");
          }
          deleted.push(path);
          return new Response(null, { status: 204 });
        }
        if (path === orgPath)
          return exists
            ? Response.json({
                id: mode === "replaced" && deleted.length ? 2 : 1,
                username: org,
                description: mode === "foreign-org" ? "other" : "ours"
              })
            : new Response(null, { status: 404 });
        expect(path).toBe(`${orgPath}/repos?page=1&limit=50`);
        return Response.json(
          [...names]
            .slice(0, 2)
            .map((name) => ({ name, owner: { id: mode === "foreign-repo" ? 2 : 1, login: org } }))
        );
      };
      const result = removeTestOrg(org, "ours", (path, method) => Promise.resolve(respond(path, method)));
      if (mode === "owned") {
        await result;
        expect(exists).toBe(false);
        expect(deleted).toEqual(
          ["one", "two", "three"].map((name) => `/repos/${org}/${name}`).concat(orgPath)
        );
      } else {
        await expect(result).rejects.toThrow("归属不符");
        expect(exists).toBe(true);
        expect(deleted).toHaveLength(mode === "replaced" ? 2 : 0);
      }
    }
  );
});
