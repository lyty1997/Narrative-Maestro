/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：验证正式版本、作者决定的准确归属和不可改写性，保留旧稿及未核对状态。
 */

import { beforeAll, describe, expect, it } from "vitest";
import { createUuidV7 as uuid } from "@narrative-maestro/shared";
import { openAuthorFixture, type AuthorBook, type AuthorFixture } from "./author-fixture.ts";

let f: AuthorFixture;
beforeAll(async () => {
  f = await openAuthorFixture();
  return f.close;
});
const refA = "a".repeat(40),
  refB = "b".repeat(40);
async function seed(w: AuthorBook, n = 1) {
  const id = uuid();
  await f.sql`INSERT INTO chapters(id,tenant_id,project_id,volume_id,chapter_number,title,status,git_ref)
   VALUES(${id},${w.tenantId},${w.project},${w.volume},${n},'港口','APPROVED',${refA})`;
  return id;
}
async function register(w: AuthorBook, chapter: string, ref: string, source = "author") {
  const version = uuid();
  await f.sql`INSERT INTO chapter_versions(id,tenant_id,project_id,chapter_id,git_ref,source,created_by_user_id)
   VALUES(${version},${w.tenantId},${w.project},${chapter},${ref},${source},${w.userId})`;
  return version;
}
function read(chapter: string) {
  return f.sql`SELECT c.current_version_id AS version,d.mode,d.id FROM chapters c
    LEFT JOIN chapter_decisions d ON d.version_id=c.current_version_id
    WHERE c.id=${chapter}`;
}
function decide(w: AuthorBook, chapter: string, version: string, ref: string, id = uuid()) {
  return f.sql`INSERT INTO chapter_decisions(id,tenant_id,project_id,chapter_id,user_id,version_id,git_ref,mode)
  VALUES(${id},${w.tenantId},${w.project},${chapter},${w.userId},${version},${ref},'direct')`;
}
describe("正式版本与作者决定", () => {
  it("APPROVED 无注册版本仍待核，登记后只关联版本，换版及同文回退均不继承", async () => {
    const w = await f.author(),
      id = await seed(w);
    expect(await read(id)).toEqual([{ version: null, mode: null, id: null }]);
    const a = await register(w, id, refA);
    expect(await read(id)).toEqual([{ version: a, mode: null, id: null }]);
    const decision = uuid();
    await decide(w, id, a, refA, decision);
    await f.sql`UPDATE chapters SET revision=revision+1 WHERE id=${id}`;
    expect(await read(id)).toEqual([{ version: a, mode: "direct", id: decision }]);
    const c = "c".repeat(40);
    for (const [ref, source] of [
      [refB, "author"],
      [c, "revert"]
    ] as const) {
      await f.sql`UPDATE chapters SET git_ref=${ref},revision=revision+1 WHERE id=${id}`;
      expect(await read(id)).toEqual([{ version: null, mode: null, id: null }]);
      const next = await register(w, id, ref, source);
      expect(await read(id)).toEqual([{ version: next, mode: null, id: null }]);
    }
    expect(await f.sql`SELECT version_id,id FROM chapter_decisions WHERE chapter_id=${id}`).toEqual([
      { version_id: a, id: decision }
    ]);
    expect(await f.sql`SELECT git_ref FROM chapter_versions WHERE chapter_id=${id} ORDER BY git_ref`).toEqual(
      [{ git_ref: refA }, { git_ref: refB }, { git_ref: c }]
    );
  });
  it("先登记后切换只定位已登记的同章版本，另章同引用无效，失效须指向原决定", async () => {
    const w = await f.author(),
      id = await seed(w),
      sibling = await seed(w, 2);
    const a = await register(w, id, refA),
      b = await register(w, id, refB);
    const cid = "c".repeat(40);
    await register(w, sibling, cid);
    const decision = uuid();
    await decide(w, id, a, refA, decision);
    const invalidate = (version: string, ref: string, target: string, change = uuid()) =>
      f.sql`INSERT INTO chapter_decisions(id,tenant_id,user_id,project_id,chapter_id,version_id,git_ref,mode,invalidates_id)
       VALUES(${change},${w.tenantId},${w.userId},${w.project},${id},${version},${ref},'invalidated',${target})`;
    await expect(invalidate(b, refB, decision)).rejects.toMatchObject({ code: "23514" });
    const obsolete = uuid();
    await invalidate(a, refA, decision, obsolete);
    await expect(invalidate(a, refA, obsolete)).rejects.toMatchObject({ code: "23514" });
    await expect(invalidate(a, refA, decision)).rejects.toMatchObject({ code: "23505" });
    await f.sql`UPDATE chapters SET git_ref=${refB} WHERE id=${id}`;
    expect(await read(id)).toEqual([{ version: b, mode: null, id: null }]);
    await f.sql`UPDATE chapters SET git_ref=${cid} WHERE id=${id}`;
    expect(await read(id)).toEqual([{ version: null, mode: null, id: null }]);
  });
  it("同书同 SHA 不能跨章挪用，拒绝异作者和伪报告，决定只追加", async () => {
    const w = await f.author(),
      other = await f.author(),
      id = await seed(w),
      sibling = await seed(w, 2);
    const a = await register(w, id, refA),
      b = await register(w, sibling, refA);
    await expect(f.sql`UPDATE chapters SET current_version_id=${b} WHERE id=${id}`).rejects.toMatchObject({
      code: "23503"
    });
    await expect(decide(w, id, b, refA)).rejects.toMatchObject({ code: "23503" });
    await expect(decide(w, id, a, refB)).rejects.toMatchObject({ code: "23503" });
    await expect(decide({ ...w, userId: other.userId }, id, a, refA)).rejects.toMatchObject({
      code: "23503"
    });
    await expect(f.sql`INSERT INTO chapter_decisions(id,tenant_id,project_id,chapter_id,user_id,version_id,git_ref,mode)
     VALUES(${uuid()},${w.tenantId},${w.project},${id},${w.userId},${a},${refA},'reviewed')`).rejects.toMatchObject(
      { code: "23514" }
    );
    const decision = uuid();
    await decide(w, id, a, refA, decision);
    await expect(
      f.sql`UPDATE chapter_decisions SET mode='imported' WHERE id=${decision}`
    ).rejects.toMatchObject({ code: "42501" });
    await expect(f.sql`DELETE FROM chapter_decisions WHERE id=${decision}`).rejects.toMatchObject({
      code: "42501"
    });
    expect(await read(id)).toEqual([{ version: a, mode: "direct", id: decision }]);
    expect(await read(sibling)).toEqual([{ version: b, mode: null, id: null }]);
  });
});
