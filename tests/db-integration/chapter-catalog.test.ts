/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：通过真实会话和原章链接验证显示号、存储路径与历史定位相互独立。
 */

import { z } from "zod";
import { beforeAll, describe, expect, it } from "vitest";
import { createUuidV7 } from "@narrative-maestro/shared";
import { openAuthorFixture, type AuthorFixture, type AuthorBook } from "./author-fixture.ts";

let f: AuthorFixture;
beforeAll(async () => {
  f = await openAuthorFixture();
  return f.close;
});

function create(who: AuthorBook, n: number, volume = who.volume) {
  return f.request(
    who,
    who.p + "/chapters",
    { volume_id: volume, chapter_number: n, title: "江水" },
    `chapter.create:${createUuidV7()}`
  );
}
describe("原章和目录", () => {
  it("按需列出活动卷，空卷也有独立卷名和卷号，普通目录不增加字段", async () => {
    const who = await f.author();
    const { tenantId, project, volume } = who;
    const second = createUuidV7();
    const url = who.p + "/catalog";
    await f.sql`UPDATE volumes SET title='故乡' WHERE id=${volume}`;
    await f.sql`INSERT INTO volumes(id,tenant_id,project_id,volume_number,title,chapter_range,deleted_at) VALUES
      (${second},${tenantId},${project},5,'归途','[1,12)',null),
      (${createUuidV7()},${tenantId},${project},3,'不可见','[1,12)',now())`;
    expect((await create(who, 1)).status).toBe(201);
    expect((await create(who, 2)).status).toBe(201);
    const plain = await f.request(who, url);
    expect(plain.body).not.toHaveProperty("data.volumes");
    expect((await f.request(who, url + "?include_volumes=false")).body).not.toHaveProperty("data.volumes");
    const detailed = await f.request(who, url + "?include_volumes=true");
    expect(detailed).toMatchObject({ status: 200, cache: "no-store" });
    const data = z.object({ data: z.record(z.string(), z.unknown()) });
    expect(data.parse(detailed.body).data).toEqual({
      ...data.parse(plain.body).data,
      volumes: [
        { volume_id: volume, volume_number: 1, title: "故乡" },
        { volume_id: second, volume_number: 5, title: "归途" }
      ]
    });
    for (const flag of ["1", "true&include_volumes=false"]) {
      expect((await f.request(who, url + "?include_volumes=" + flag)).status).toBe(400);
    }
    expect((await f.request(await f.author(), url + "?include_volumes=true")).status).toBe(404);
  });

  it("目录区分空作品、跨作者、未登录和错误标识", async () => {
    const who = await f.author(),
      other = await f.author(),
      url = who.p + "/catalog";
    const empty = await f.request(who, url);
    z.object({ meta: z.object({ trace_id: z.string().min(1), request_id: z.string().min(1) }) }).parse(
      empty.body
    );
    expect(empty).toMatchObject({
      status: 200,
      cache: "no-store",
      body: {
        data: { catalog_revision: 1, chapters: [] }
      }
    });
    expect(await f.request(other, url)).toMatchObject({
      status: 404,
      body: { error_code: "project.not_found" }
    });
    expect(await f.request({ ...who, cookie: "" }, url)).toMatchObject({ status: 401, cache: "no-store" });
    expect(await f.request(who, "/api/v1/projects/not-an-id/catalog")).toMatchObject({ status: 404 });
    await f.sql`UPDATE projects SET deleted_at=now() WHERE id=${who.project}`;
    expect(await f.request(who, url)).toMatchObject({ status: 404 });
  });

  it("迁卷后同号仍按原章回读当前正文和指定旧稿，显示策略不触碰剧情版本", async () => {
    const who = await f.author(),
      { tenantId, project, userId } = who,
      v2 = createUuidV7();
    const current = "a".repeat(40),
      history = "b".repeat(40);
    await f.sql`INSERT INTO volumes(id,tenant_id,project_id,volume_number,title,chapter_range) VALUES (${v2},${tenantId},${project},2,'第二卷','[1,50)')`;
    expect((await create(who, 10001)).status).toBe(201);
    expect((await create(who, 1)).status).toBe(201);
    const [old] = await f.sql<
      { id: string }[]
    >`UPDATE chapters SET git_ref=${current} WHERE project_id=${project} AND chapter_number=10001 RETURNING id`;
    if (!old) throw new Error("没有原章");
    await f.sql`INSERT INTO chapter_versions(id,tenant_id,project_id,chapter_id,git_ref,source,created_by_user_id)
        VALUES (${createUuidV7()},${tenantId},${project},${old.id},${history},'author',${userId}),
        (${createUuidV7()},${tenantId},${project},${old.id},${current},'author',${userId})`;
    f.files.set(`${project}:chapters/v01/ch10001.md:${current}`, "原章新结尾");
    f.files.set(`${project}:chapters/v01/ch10001.md:${history}`, "原章旧结尾");
    f.files.set(`${project}:chapters/v01/ch001.md:${current}`, "同号干扰");
    const oldId = old.id;
    const url = `/api/v1/chapters/${oldId}`;
    async function checkLinks(): Promise<void> {
      expect(await f.request(who, url + "?include_content=true")).toMatchObject({
        status: 200,
        cache: "no-store",
        body: {
          data: { id: oldId, chapter_number: 10001, git_ref: current, content_markdown: "原章新结尾" }
        }
      });
      expect(await f.request(who, url + "/versions/" + history)).toMatchObject({
        status: 200,
        cache: "no-store",
        body: { data: { chapter_id: oldId, sha: history, content_markdown: "原章旧结尾" } }
      });
    }
    await checkLinks();
    // 目录写接口另验。这里固定移动与编号记录，原章内容版本保持不变。
    await f.sql`UPDATE chapters SET volume_id=${v2},catalog_position=1,in_main_order=false WHERE id=${old.id}`;
    expect(await f.request(who, who.p + "/catalog")).toMatchObject({
      body: {
        data: {
          catalog_revision: 4,
          story_order_revision: 4,
          chapters: [
            { volume_id: who.volume, display_number: 1 },
            { chapter_id: old.id, volume_id: v2, display_number: 2 }
          ]
        }
      }
    });
    await f.sql`UPDATE projects SET chapter_numbering='per_volume' WHERE id=${project}`;
    const view = await f.request(who, who.p + "/catalog");
    expect(view).toMatchObject({
      body: {
        data: {
          catalog_revision: 5,
          story_order_revision: 4,
          chapters: [
            { volume_id: who.volume, display_number: 1, effective_order: 1 },
            {
              chapter_id: old.id,
              volume_id: v2,
              display_number: 1,
              effective_order: 2,
              in_main_order: false,
              in_story: true
            }
          ]
        }
      }
    });
    expect(JSON.stringify(view.body)).not.toContain("file_path");
    await checkLinks();
    // 顺序也取决于卷本身。卷顺序翻转后，不能给新顺序发回旧目录版本。
    await f.sql`UPDATE volumes SET volume_number=3 WHERE id=${who.volume}`;
    expect(await f.request(who, who.p + "/catalog")).toMatchObject({
      body: {
        data: {
          catalog_revision: 6,
          story_order_revision: 5,
          chapters: [
            { chapter_id: old.id, effective_order: 1 },
            { volume_id: who.volume, effective_order: 2 }
          ]
        }
      }
    });
    await checkLinks();
    await f.sql`UPDATE chapters SET deleted_at=now() WHERE id=${old.id}`;
    expect((await f.request(who, url + "/versions/" + history)).status).toBe(404);
    expect(await f.sql`SELECT chapter_number,file_path,revision FROM chapters WHERE id=${old.id}`).toEqual([
      { chapter_number: 10001, file_path: "chapters/v01/ch10001.md", revision: 1 }
    ]);
    expect(
      await f.sql`SELECT git_ref FROM chapter_versions WHERE chapter_id=${old.id} ORDER BY git_ref`
    ).toEqual([{ git_ref: current }, { git_ref: history }]);
  });

  it("历史版本不得把另一作品的仓库与本章配在一起", async () => {
    const who = await f.author(),
      other = createUuidV7();
    expect((await create(who, 1)).status).toBe(201);
    await f.sql`INSERT INTO projects(id,tenant_id,title,template_id,git_repo_path) VALUES(${other},${who.tenantId},'山下','xuanhuan',${other})`;
    await expect(f.sql`INSERT INTO chapter_versions(id,tenant_id,project_id,chapter_id,git_ref,source,created_by_user_id)
      SELECT ${createUuidV7()},tenant_id,${other},id,${"a".repeat(40)},'author',${who.userId} FROM chapters WHERE project_id=${who.project}`).rejects.toMatchObject(
      { code: "23503" }
    );
    expect(await f.sql`SELECT id FROM chapter_versions WHERE project_id=${other}`).toHaveLength(0);
  });

  it("原章号不可重写，删除后仍保留；并发同号只产生一个新目标", async () => {
    const who = await f.author();
    expect((await create(who, 1)).status).toBe(201);
    await expect(
      f.sql`UPDATE chapters SET chapter_number=10 WHERE project_id=${who.project}`
    ).rejects.toMatchObject({ code: "23514" });
    await f.sql`UPDATE chapters SET deleted_at=now() WHERE project_id=${who.project}`;
    expect(await create(who, 1)).toMatchObject({
      status: 409,
      body: { error_code: "chapter.number_conflict" }
    });
    const replies = await Promise.all([create(who, 2), create(who, 2)]);
    expect(replies.map((r) => r.status).sort()).toEqual([201, 409]);
    expect(replies.find((r) => r.status === 409)?.body).toMatchObject({
      error_code: "chapter.number_conflict"
    });
    expect(
      await f.sql`SELECT file_path FROM chapters WHERE project_id=${who.project} ORDER BY chapter_number`
    ).toEqual([{ file_path: "chapters/v01/ch001.md" }, { file_path: "chapters/v01/ch002.md" }]);
    expect(await f.request(who, who.p + "/catalog")).toMatchObject({
      body: { data: { chapters: [{ display_number: 1 }] } }
    });
  });
});
