/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：在同一 PostgreSQL 库验证雾港双书的真实章节主键、租户隔离、重复播种与按书清退。
 */
import { describe, expect, it } from "vitest";
import { createUuidV7 as uuid } from "@narrative-maestro/shared";
import { fogHarbor } from "../helpers/fog-harbor.ts";
import { openAuthorFixture, type AuthorBook, type AuthorFixture } from "./author-fixture.ts";

async function secondBook(f: AuthorFixture, a: AuthorBook, separate: boolean): Promise<AuthorBook> {
  if (separate) return f.author();
  // 活跃书名在同一租户内唯一，保留两书相同的章名、章序、原文和版本。
  const project = uuid(),
    volume = uuid();
  await f.sql`insert into projects(id,tenant_id,title,template_id,git_repo_path)
    values (${project},${a.tenantId},'雾港乙','xuanhuan',${project})`;
  await f.sql`insert into volumes(id,tenant_id,project_id,volume_number,title,chapter_range)
    values (${volume},${a.tenantId},${project},1,'第一卷','[1,121)')`;
  return { ...a, project, volume, p: "/api/v1/projects/" + project };
}

function sample(w: AuthorBook) {
  return fogHarbor(w.project, w.volume, w.tenantId);
}

async function seed(f: AuthorFixture, w: AuthorBook) {
  const rows = sample(w).map((chapter) => ({
    id: chapter.chapterId,
    tenant_id: w.tenantId,
    project_id: chapter.projectId,
    volume_id: chapter.volumeId,
    chapter_number: chapter.chapterNumber,
    title: chapter.title,
    status: "DRAFTING",
    draft_substate: "done",
    git_ref: chapter.gitRef,
    draft_base_git_ref: chapter.gitRef,
    draft_base_chapter_revision: 1,
    draft_session_id: uuid(),
    draft_updated_at: new Date().toISOString(),
    draft_content_temp: chapter.content
  }));
  // 仅允许本书同一章序重入。异书主键冲突必须由 PostgreSQL 报错，不能被笼统忽略。
  return (
    await f.sql`insert into chapters ${f.sql(rows)}
    on conflict (tenant_id,project_id,chapter_number) do nothing returning id`
  ).length;
}

async function verify(f: AuthorFixture, w: AuthorBook) {
  const expected = sample(w);
  const page = await f.tx(w, (db) => db.chapters.listChapters(w.project, { limit: 120 }));
  expect(page.nextCursor).toBeNull();
  expect(page.items).toHaveLength(120);
  expect(page.items.map((row) => row.chapterNumber)).toEqual(Array.from({ length: 120 }, (_, i) => i + 1));
  return page.items.map((row, i) => {
    const chapter = expected[i];
    if (!chapter) throw Error("缺少对应的虚构章节");
    expect([row.tenantId, row.projectId, row.volumeId, row.id, row.gitRef]).toEqual([
      w.tenantId,
      w.project,
      w.volume,
      chapter.chapterId,
      chapter.gitRef
    ]);
    expect(row.draftContentTemp === chapter.content).toBe(true);
    return [row.id, row.revision, row.draftRevision, row.draftSessionId];
  });
}

async function retire(f: AuthorFixture, w: AuthorBook) {
  // 0029 禁止物理删除章节或复用定位。仅软清退目标作品，其余原件由测试运行器随库回收。
  return f.sql.begin(async (tx) => {
    const chapters = await tx`update chapters set deleted_at=now()
      where tenant_id=${w.tenantId} and project_id=${w.project} and volume_id=${w.volume} and deleted_at is null`;
    const volumes = await tx`update volumes set deleted_at=now()
      where tenant_id=${w.tenantId} and project_id=${w.project} and id=${w.volume} and deleted_at is null`;
    const projects = await tx`update projects set deleted_at=now()
      where tenant_id=${w.tenantId} and id=${w.project} and deleted_at is null`;
    return [chapters.count, volumes.count, projects.count];
  });
}

describe("雾港双书", () => {
  it.each([
    ["同租户先甲后乙", false, false],
    ["同租户先乙后甲", false, true],
    ["跨租户同名先甲后乙", true, false],
    ["跨租户同名先乙后甲", true, true]
  ] as const)("%s", async (_, separate, reverse) => {
    const f = await openAuthorFixture();
    try {
      const a = await f.author();
      const b = await secondBook(f, a, separate);
      expect(a.tenantId !== b.tenantId).toBe(separate);
      const titles = await f.sql<
        { title: string }[]
      >`select title from projects where id in (${a.project},${b.project})`;
      expect(titles).toHaveLength(2);
      expect(new Set(titles.map((s) => s.title)).size).toBe(separate ? 1 : 2);
      const [first, second] = reverse ? [b, a] : [a, b];
      expect(await seed(f, first)).toBe(120);
      expect(await seed(f, second)).toBe(120);
      const left = await verify(f, a),
        right = await verify(f, b);
      expect(new Set([...left, ...right].map(([id]) => id)).size).toBe(240);
      for (const [who, other] of [
        [a, b],
        [b, a]
      ] as const) {
        // 故意只传对方作品号，不附租户过滤条件，验证真实业务池行级隔离。
        const foreign = await f.tx(who, (db) => db.chapters.listChapters(other.project, { limit: 120 }));
        expect(foreign.items).toHaveLength(separate ? 0 : 120);
        expect((await f.request(who, other.p + "/chapters?limit=1")).status).toBe(separate ? 404 : 200);
      }
      expect(await seed(f, second)).toBe(0);
      expect(await seed(f, first)).toBe(0);
      expect(await verify(f, a)).toEqual(left);
      expect(await verify(f, b)).toEqual(right);
      await expect(
        f.sql`delete from chapters where tenant_id=${b.tenantId} and project_id=${b.project} and chapter_number=1`
      ).rejects.toMatchObject({ code: "23514" });
      expect(await retire(f, b)).toEqual([120, 1, 1]);
      expect(await retire(f, b)).toEqual([0, 0, 0]);
      expect((await f.request(b, b.p + "/chapters?limit=1")).status).toBe(404);
      expect(await verify(f, a)).toEqual(left);
      expect(
        await f.sql`select count(*)::int as preserved from chapters where tenant_id=${b.tenantId}
        and project_id=${b.project} and deleted_at is not null`
      ).toEqual([{ preserved: 120 }]);
    } finally {
      await f.close();
    }
  });
});
