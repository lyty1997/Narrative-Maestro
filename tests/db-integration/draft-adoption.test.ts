/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：实际登录提交候选区间，逐字核对工作稿、采纳前原件、幂等与采纳记录。
 */

import { createHash } from "node:crypto";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createUuidV7 as uuid, DraftAdoptionReceiptSchema } from "@narrative-maestro/shared";
import { z } from "zod";
import { queuedBook, proposalFixture } from "./writer-proposal-fixture.ts";
import { PgMaterialRepository } from "../../packages/core/src/repositories/pg/material-repository.ts";
import { PgChapterVersionRepository } from "../../packages/core/src/repositories/pg/chapter-version-repository.ts";
import { registerBookVersion } from "./writing-fixture.ts";

let f: Awaited<ReturnType<typeof proposalFixture>>;
type Book = Awaited<ReturnType<typeof queuedBook>>;
beforeEach(async () => {
  f = await proposalFixture();
});
afterEach(async () => {
  await f.close();
});

const point = (start: number, end: number) => ({ start, end });
const key = () => "chapter.draft.adopt:" + uuid();
const digest = (text: string) => createHash("sha256").update(text).digest("hex");
const url = (b: Book) => b.c + "/draft/adoptions";
const history = (b: Book) => b.c + "/workbench?include_adoptions=true";
const original = (b: Book) => b.w.p + "/materials/manuscript/" + b.chapter + "/versions";
const apply = (b: Book, input: unknown, k = key()) => f.request(b.w, url(b), input, k);
const read = (b: Book) => f.tx(b.w, (tx) => tx.chapters.findChapterById(b.chapter));
const receipt = z.object({ data: DraftAdoptionReceiptSchema });
const command = (b: Book, text: string, extra: Record<string, unknown> = {}) => ({
  writing_id: b.id,
  chapter_revision: 1,
  draft_revision: 2,
  base_git_ref: null,
  draft_session_id: b.session,
  base_sha256: digest(text),
  action: "replace",
  source: point(1, 2),
  target: point(1, 2),
  ...extra
});
const stale = { status: 409, body: { error_code: "director.proposal_stale" } };
async function prepare(text = "门🔑后", selected = point(1, 2)) {
  const b = await queuedBook(f, async (book) => {
    expect((await book.edit(text)).status).toBe(200);
    return book.input("rewrite", "改写选段", 2, { scope: "selection", selection: selected });
  });
  await f.run(b.job, { content: "雪🦊影" });
  return { b, input: command(b, text, { target: selected }) };
}

it("按码点只替换钥匙，保留原稿和建议。同键重放及重登不增加采纳、用量或编辑版本", async () => {
  const { b, input } = await prepare();
  const k = key();
  const saved = await apply(b, input, k);
  expect(saved).toMatchObject({ status: 201, cache: "no-store" });
  const first = receipt.parse(saved.body).data;
  expect(first.draft).toMatchObject({
    chapter_id: b.chapter,
    draft_revision: 3,
    draft_base_git_ref: null,
    draft_base_chapter_revision: 1
  });
  expect(await read(b)).toMatchObject({
    draftContentTemp: "门🦊后",
    draftRevision: 3,
    draftSources: null,
    revision: 1,
    gitRef: null,
    status: "BACKLOG"
  });
  const logged = await f.relogin(b.w);
  expect((await apply(b, input, k)).status).toBe(401);
  expect(await f.request(logged, original(b) + "/" + first.before_version_id)).toMatchObject({
    status: 200,
    body: {
      data: {
        operation: "before_replace",
        original: { content: "门🔑后", draft_revision: 2 },
        source_ranges: [{ source: "author", start: 0, end: 3 }]
      }
    }
  });
  expect(await f.request(logged, url(b), input, k)).toMatchObject({ status: 201, body: { data: first } });
  expect(await f.request(logged, url(b), { ...input, source: point(0, 1) }, k)).toMatchObject({
    status: 409,
    body: { error_code: "request.idempotency_conflict" }
  });
  expect(await read(b)).toMatchObject({ draftContentTemp: "门🦊后", draftRevision: 3 });
  expect(await b.usage()).toHaveLength(1);
  expect(f.calls).toHaveLength(1);
});

it("按需在同一快照读取本章最近采纳，重登只取关联，不能拼入读取中途采纳的新版", async () => {
  const { b, input } = await prepare();
  const raw = b.c + "/workbench";
  for (const query of ["", "?include_adoptions=false"]) {
    const response = await f.request(b.w, raw + query);
    expect(response.status).toBe(200);
    expect(response.body).not.toHaveProperty("data.last_adoption");
  }
  expect((await f.request(b.w, raw + "?include_adoptions=yes")).status).toBe(400);
  expect((await f.request(b.w, history(b) + "&include_adoptions=false")).status).toBe(400);
  const spy = vi.spyOn(PgChapterVersionRepository.prototype, "readCurrentApproval");
  let recorded: z.infer<typeof DraftAdoptionReceiptSchema> | undefined;
  spy.mockImplementationOnce(async function (this: PgChapterVersionRepository, id) {
    const value = await this.readCurrentApproval(id);
    recorded = receipt.parse((await apply(b, input)).body).data;
    return value;
  });
  try {
    expect(await f.request(b.w, history(b))).toMatchObject({
      status: 200,
      cache: "no-store",
      body: { data: { last_adoption: null, draft: { draft_revision: 2, draft_content_temp: "门🔑后" } } }
    });
  } finally {
    spy.mockRestore();
  }
  if (!recorded) throw new Error("没有发生并发采纳");
  const next = await f.relogin(b.w);
  const last = {
    adoption_id: recorded.adoption_id,
    writing_id: b.id,
    before_version_id: recorded.before_version_id,
    chapter_revision: 1,
    draft_revision: 3
  };
  const fresh = await f.request(next, history(b));
  expect(fresh).toMatchObject({
    status: 200,
    cache: "no-store",
    body: { data: { draft: { draft_revision: 3, draft_content_temp: "门🦊后" } } }
  });
  expect(
    z.object({ data: z.object({ last_adoption: z.unknown() }) }).parse(fresh.body).data.last_adoption
  ).toEqual(last);
  expect((await f.request(next, raw)).body).not.toHaveProperty("data.last_adoption");
  expect((await f.request(b.w, history(b))).status).toBe(401);
});

it("重复句只认冻结区间，未同步稿和越界不按同文猜位置", async () => {
  const { b, input } = await prepare("雨停了。雨停了。", point(4, 8));
  const before = await read(b);
  for (const changes of [
    { target: point(0, 4) },
    { source: point(0, 4) },
    { action: "insert", target: point(4, 4) },
    { base_sha256: digest("雨停了。又下雪。") }
  ]) {
    expect(await apply(b, { ...input, ...changes })).toMatchObject(stale);
  }
  expect(await read(b)).toEqual(before);
  expect((await apply(b, input)).status).toBe(201);
  expect((await read(b))?.draftContentTemp).toBe("雨停了。🦊");
});

it("整章须先比较，空白起稿也保留无手稿的原始身份", async () => {
  const b = await queuedBook(f);
  await f.run(b.job, { content: "空白的第一页" });
  const input = command(b, "", { draft_revision: 1, target: point(0, 0), source: point(0, 6) });
  expect(await apply(b, input)).toMatchObject(stale);
  const saved = await apply(b, { ...input, compared: true });
  expect(saved.status).toBe(201);
  const before = receipt.parse(saved.body).data.before_version_id;
  expect(await f.request(b.w, original(b) + "/" + before)).toMatchObject({
    body: {
      data: {
        original: { content: null, has_unpublished_draft: false },
        source_ranges: []
      }
    }
  });
  expect(await read(b)).toMatchObject({ draftContentTemp: "空白的第一页", draftRevision: 2 });
});

it("清空并同步过的空稿仍是作者的稿，采纳前回读不能误判为无稿", async () => {
  const b = await queuedBook(f, async (book) => {
    expect((await book.edit("")).status).toBe(200);
    return book.input("draft", "试写开头", 2);
  });
  await f.run(b.job, { content: "门开了。" });
  const input = command(b, "", { target: point(0, 0), source: point(0, 4), compared: true });
  const saved = await apply(b, input);
  expect(saved.status).toBe(201);
  const before = receipt.parse(saved.body).data.before_version_id;
  expect(await f.request(b.w, original(b) + "/" + before)).toMatchObject({
    body: {
      data: {
        original: { content: "", has_unpublished_draft: true, draft_revision: 2 }
      }
    }
  });
  expect(await read(b)).toMatchObject({ draftContentTemp: "门开了。", draftRevision: 3, draftSources: null });
});

it.each(["门🔑后", "手写新稿"])(
  "同一采样周期内采纳后保存 %s，只有还原原稿才保全被替换的成稿",
  async (text) => {
    const { b, input } = await prepare();
    expect((await apply(b, input)).status).toBe(201);
    expect((await b.edit(text, 3)).status).toBe(200);
    expect((await b.edit("稍后继续写", 4)).status).toBe(200);
    const user = await f.relogin(b.w);
    const page = await f.request(user, original(b));
    const points = z
      .object({ data: z.array(z.object({ id: z.string(), operation: z.string(), revision: z.number() })) })
      .parse(page.body).data;
    const copies = points.filter((p) => p.operation === "before_replace" && p.revision === 3);
    expect(copies).toHaveLength(text === "门🔑后" ? 1 : 0);
    if (copies[0])
      expect(await f.request(user, original(b) + "/" + copies[0].id)).toMatchObject({
        status: 200,
        body: { data: { original: { content: "门🦊后", draft_revision: 3 } } }
      });
    expect((await changes(b)).list).toHaveLength(1);
  }
);

it("撤销时保全失败，当前成稿、采纳记录和历史一起回滚，仍可重试", async () => {
  const { b, input } = await prepare();
  expect((await apply(b, input)).status).toBe(201);
  const before = await changes(b);
  const spy = vi.spyOn(PgMaterialRepository.prototype, "retain").mockImplementationOnce(async function (
    this: PgMaterialRepository,
    record
  ) {
    await this.retain(record);
    throw new Error("模拟留稿失败");
  });
  try {
    expect((await b.edit("门🔑后", 3)).status).toBe(500);
    expect(spy).toHaveBeenCalledWith(expect.objectContaining({ operation: "before_replace" }));
  } finally {
    spy.mockRestore();
  }
  expect(await read(b)).toMatchObject({ draftContentTemp: "门🦊后", draftRevision: 3 });
  expect(await changes(b)).toEqual(before);
  expect((await b.edit("门🔑后", 3)).status).toBe(200);
});

it.each(["draft", "auto"])("%s 按选段取材起草整章，只在对比后允许替换整章", async (action) => {
  const text = "门🔑后";
  const b = await queuedBook(f, async (book) => {
    expect((await book.edit(text)).status).toBe(200);
    return book.input(action, "帮我写本章", 2, { scope: "selection", selection: point(1, 2) });
  });
  await f.run(b.job, { content: "雪🦊影" });
  const input = command(b, text, { target: point(0, 3), source: point(0, 3) });
  expect(await apply(b, input)).toMatchObject(stale);
  expect(await apply(b, { ...input, compared: true })).toMatchObject({ status: 201 });
  expect((await read(b))?.draftContentTemp).toBe("雪🦊影");
});

it("续写仅按选段取材时仍在章末插入，不允许替换取材处", async () => {
  const text = "门🔑后\r\n";
  const selection = point(1, 2);
  const b = await queuedBook(f, async (book) => {
    expect((await book.edit(text)).status).toBe(200);
    return book.input("continue", "接着写", 2, { scope: "selection", selection });
  });
  await f.run(b.job, { content: "雪🦊影" });
  const input = command(b, text, { target: selection });
  expect(await apply(b, input)).toMatchObject(stale);
  expect(await apply(b, { ...input, action: "insert", target: point(5, 5) })).toMatchObject({ status: 201 });
  expect((await read(b))?.draftContentTemp).toBe(text + "🦊");
});

it.each([true, false])("撤销采纳在章锁内核验原正式版。确认期间回退 %s", async (reverted) => {
  const ref = "c".repeat(40);
  const text = "旧稿";
  const b = await queuedBook(f, async (book) => {
    const v = await registerBookVersion(f, book, text, ref);
    return book.input("continue", "续写", 1, { chapter_revision: v.revision, base_git_ref: ref });
  });
  await f.run(b.job, { content: "山外雪" });
  const input = command(b, text, {
    chapter_revision: 2,
    draft_revision: 1,
    base_git_ref: ref,
    target: point(2, 2),
    action: "insert"
  });
  expect((await apply(b, input)).status).toBe(201);
  const before = await changes(b);
  const undo = (body: unknown, k = "chapter.draft.discard:" + uuid()) =>
    f.request(b.w, b.c + "/draft/discard", body, k);
  const basis = { draft_revision: 2, chapter_revision: 2, base_git_ref: ref };
  expect((await undo({ draft_revision: 2, chapter_revision: 2 })).status).toBe(400);
  expect((await undo({ draft_revision: 2, base_git_ref: ref })).status).toBe(400);
  if (reverted) {
    const next = await registerBookVersion(f, b, "另一正式版", "d".repeat(40));
    for (const [body, error_code] of [
      [{ ...basis, draft_revision: 1 }, "chapter.draft_revision_conflict"],
      [basis, "chapter.revision_conflict"],
      [{ ...basis, chapter_revision: next.revision }, "chapter.git_ref_conflict"],
      [{ ...basis, chapter_revision: next.revision, base_git_ref: next.ref }, "chapter.draft_base_conflict"]
    ] as const) {
      expect(await undo(body)).toMatchObject({ status: 409, body: { error_code } });
    }
    expect(await read(b)).toMatchObject({ draftContentTemp: "旧稿外", draftRevision: 2, gitRef: next.ref });
    expect(await changes(b)).toEqual(before);
    // 普通丢弃仍允许作者明确放弃基于旧正式版的工作稿。
    expect((await undo({ draft_revision: 2 })).status).toBe(200);
    return;
  }
  const k = "chapter.draft.discard:" + uuid();
  const discarded = { status: 200, body: { data: { draft_revision: 3, discarded: true } } };
  expect(await undo(basis, k)).toMatchObject(discarded);
  expect(await read(b)).toMatchObject({ draftContentTemp: null, draftRevision: 3, gitRef: ref });
  const after = await changes(b);
  expect(after.list).toEqual(before.list);
  expect(await undo(basis, k)).toMatchObject(discarded);
  expect(await undo({ ...basis, base_git_ref: null }, k)).toMatchObject({
    status: 409,
    body: { error_code: "request.idempotency_conflict" }
  });
  expect(await changes(b)).toEqual(after);
});

it("续写在已登记正式版末尾插入选定部分，不写回文件，也不接管正式版或批准", async () => {
  const text = "门🔑后\r\n";
  const b = await queuedBook(f, async (book) => {
    const v = await registerBookVersion(f, book, text);
    return book.input("continue", "接着写", 1, { chapter_revision: v.revision, base_git_ref: v.ref });
  });
  await f.run(b.job, { content: "雪地里，钟声渐远。" });
  const input = command(b, text, {
    chapter_revision: 2,
    draft_revision: 1,
    base_git_ref: "c".repeat(40),
    source: point(4, 9),
    target: point(5, 5),
    action: "insert"
  });
  expect(await apply(b, { ...input, target: point(3, 3) })).toMatchObject(stale);
  expect(await apply(b, { ...input, target: point(0, 5), action: "replace", compared: true })).toMatchObject(
    stale
  );
  const k = key();
  const saved = await apply(b, input, k);
  expect(saved.status).toBe(201);
  const before = receipt.parse(saved.body).data.before_version_id;
  expect(await f.request(b.w, original(b) + "/" + before)).toMatchObject({
    body: { data: { original: { content: text, has_unpublished_draft: false } } }
  });
  expect(await read(b)).toMatchObject({
    draftContentTemp: text + "钟声渐远。",
    revision: 2,
    gitRef: "c".repeat(40),
    status: "APPROVED",
    draftSources: null
  });
  expect([...f.files.values()]).toEqual([text]);
  f.files.clear();
  expect(await apply(b, input, k)).toMatchObject({ status: 201, body: receipt.parse(saved.body) });
  expect((await changes(b)).list).toHaveLength(1);
});

async function changes(b: Book, as = b.w) {
  return f.appSql.begin(async (tx) => {
    await tx`select set_config('app.tenant_id',${as.tenantId},true),set_config('app.user_id',${as.userId},true)`;
    const list = await tx<
      {
        writing_id: string;
        before_version_id: string;
        draft_revision: number;
        result_revision: number;
      }[]
    >`
    select writing_id,before_version_id,draft_revision,result_revision
    from draft_adoptions where chapter_id=${b.chapter} order by result_revision`;
    const points = await tx<
      { id: string }[]
    >`select id from material_history where material_id=${b.chapter} order by id`;
    const snapshots = await tx<
      { id: string }[]
    >`select id from material_snapshots where material_id=${b.chapter} order by id`;
    return { list, points, snapshots };
  });
}

it("两个窗口异键同时采纳，只能保留一次，过期回执不能借用新版本", async () => {
  const { b, input } = await prepare();
  const [a, c] = await Promise.all([apply(b, input), apply(b, { ...input, draft_session_id: uuid() })]);
  const [ok, no] = a.status === 201 ? [a, c] : [c, a];
  expect(ok.status).toBe(201);
  expect(no).toMatchObject({ status: 409, body: { error_code: "chapter.draft_revision_conflict" } });
  expect((await changes(b)).list).toEqual([
    {
      writing_id: b.id,
      before_version_id: receipt.parse(ok.body).data.before_version_id,
      draft_revision: 2,
      result_revision: 3
    }
  ]);
  expect(await apply(b, { ...input, draft_revision: 3, base_sha256: digest("门🦊后") })).toMatchObject(stale);
  expect(await read(b)).toMatchObject({ draftRevision: 3, draftContentTemp: "门🦊后" });
});

it("竞争按草稿、章节、文件、最初依据顺序报告，当前同文同摘要也不能采用旧选区", async () => {
  const { b, input } = await prepare();
  const newer = await b.edit("门🔑后", 2);
  expect(newer.status).toBe(200);
  const wrong = { ...input, base_git_ref: "a".repeat(40), chapter_revision: 2 };
  const start = await changes(b);
  const check = async (extra: Record<string, unknown>, error: string) => {
    expect(await apply(b, { ...wrong, ...extra })).toMatchObject({
      status: 409,
      body: { error_code: error }
    });
  };
  await check({}, "chapter.draft_revision_conflict");
  await check({ draft_revision: 3 }, "chapter.revision_conflict");
  await check({ draft_revision: 3, chapter_revision: 1 }, "chapter.git_ref_conflict");
  expect(await apply(b, { ...input, draft_revision: 3 })).toMatchObject(stale);
  await f.sql`update chapters set draft_base_chapter_revision=null where id=${b.chapter}`;
  expect(await apply(b, { ...input, draft_revision: 3 })).toMatchObject({
    status: 409,
    body: { error_code: "chapter.draft_base_conflict" }
  });
  expect(await changes(b)).toEqual(start);
  expect(await read(b)).toMatchObject({ draftRevision: 3, draftContentTemp: "门🔑后" });
});

it("最后一条写入后抛错，采纳、阶段稿和原件一同回滚，原键可重试", async () => {
  const { b, input } = await prepare();
  const current = await read(b),
    start = await changes(b),
    k = key();
  let inserted = false;
  const spy = vi
    .spyOn(PgMaterialRepository.prototype, "recordAdoption")
    .mockImplementationOnce(async function (this: PgMaterialRepository, record) {
      await this.recordAdoption(record);
      inserted = true;
      throw new Error("模拟采纳事务终止");
    });
  try {
    expect((await apply(b, input, k)).status).toBe(500);
    expect(inserted).toBe(true);
  } finally {
    spy.mockRestore();
  }
  expect(await read(b)).toEqual(current);
  expect(await changes(b)).toEqual(start);
  expect((await apply(b, input, k)).status).toBe(201);
  expect((await changes(b)).list).toHaveLength(1);
});

it("本人作品、章节及可见委托逐一校验，写入成功和冲突回放都在撤权后隐藏", async () => {
  const { b, input } = await prepare();
  const other = await queuedBook(f);
  const sibling = uuid();
  await f.sql`insert into chapters(id,tenant_id,project_id,volume_id,title,chapter_number)
    values(${sibling},${b.w.tenantId},${b.w.project},${b.w.volume},'同卷另一章',2)`;
  expect((await f.request(b.w, url(b), input, key(), "POST", "wrong")).status).toBe(403);
  expect((await f.request({ ...b.w, cookie: "" }, url(b), input, key())).status).toBe(401);
  expect((await f.request(other.w, url(b), input, key())).status).toBe(404);
  expect((await apply(b, { ...input, writing_id: other.id })).status).toBe(404);
  expect((await f.request(b.w, url(b).replace(b.chapter, sibling), input, key())).status).toBe(404);
  for (const field of [
    { user_id: b.w.userId },
    { source: point(2, 2) },
    { source: point(-1, 1) },
    { adopt_current_base: true },
    { cli_contribution_id: uuid() },
    { source_ranges: [] },
    { target: point(1.2, 2) }
  ])
    expect(await apply(b, { ...input, ...field })).toMatchObject({
      status: 400,
      body: { error_code: "request.validation_failed" }
    });
  const valid = key(),
    failed = key();
  expect((await apply(b, input, valid)).status).toBe(201);
  expect((await changes(b, other.w)).list).toHaveLength(0);
  expect((await f.request(other.w, history(b))).status).toBe(404);
  expect(await f.request(b.w, history(b).replace(b.chapter, sibling))).toMatchObject({
    status: 200,
    body: { data: { last_adoption: null } }
  });
  expect((await apply(b, input, failed)).status).toBe(409);
  await f.sql`update chapters set deleted_at=now() where id=${b.chapter}`;
  expect((await f.request(b.w, history(b))).status).toBe(404);
  for (const k of [valid, failed]) {
    const r = await apply(b, input, k);
    expect(r).toMatchObject({ status: 404, cache: "no-store" });
    expect(JSON.stringify(r.body)).not.toMatch(/门|🦊|adoption_id|before_version_id/u);
  }
});

it("章节所在卷被移除后不再向原键回放采纳回执或冲突原文", async () => {
  const { b, input } = await prepare();
  const k = key(),
    failed = key();
  expect((await apply(b, input, k)).status).toBe(201);
  expect((await apply(b, input, failed)).status).toBe(409);
  await f.sql`update volumes set deleted_at=now() where id=${b.w.volume}`;
  const before = (await changes(b)).list[0]?.before_version_id;
  if (!before) throw new Error("缺少原稿条目");
  const checks: Record<string, number> = {};
  for (const [label, path] of Object.entries({
    detail: b.c,
    draft: b.c + "/draft",
    workbench: b.c + "/workbench",
    history: history(b),
    versions: original(b),
    original: original(b) + "/" + before
  })) {
    const response = await f.request(b.w, path);
    checks[label] = response.status;
    if (response.status === 404)
      expect(JSON.stringify(response.body)).not.toMatch(/门|🦊|adoption_id|writing_id|before_version_id/u);
  }
  const list = await f.request(b.w, b.w.p + "/chapters");
  expect(list.status).toBe(200);
  checks["listed"] = JSON.stringify(list.body).includes(b.chapter) ? 1 : 0;
  checks["lateUndo"] = (await b.edit("门🔑后", 3)).status;
  expect(checks).toEqual({
    detail: 404,
    draft: 404,
    workbench: 404,
    history: 404,
    versions: 404,
    original: 404,
    listed: 0,
    lateUndo: 404
  });
  for (const op of [k, failed, key()]) {
    const reply = await apply(b, input, op);
    expect(reply).toMatchObject({ status: 404, cache: "no-store" });
    expect(JSON.stringify(reply.body)).not.toMatch(/门|🦊|adoption_id|before_version_id/u);
  }
  expect((await changes(b)).list).toHaveLength(1);
});

it("50 万码点边界以整份合并稿计。一处多一个字就拒绝，不截断，不消耗候选", async () => {
  const text = "🔑".repeat(499999);
  const { b, input } = await prepare(text, point(499998, 499999));
  const start = await changes(b);
  expect(await apply(b, { ...input, source: point(0, 3) })).toMatchObject({
    status: 400,
    body: { error_code: "request.validation_failed" }
  });
  expect(await changes(b)).toEqual(start);
  expect((await read(b))?.draftContentTemp === text).toBe(true);
  expect((await apply(b, { ...input, source: point(1, 3) })).status).toBe(201);
  const final = await read(b);
  expect(final?.draftContentTemp === text.slice(0, -2) + "🦊影").toBe(true);
  expect(final?.draftSources).toBeNull();
}, 30000);

it("委托未交回、手改失效和额外依据变化即使声明已经比较也不会落稿", async () => {
  const b = await queuedBook(f);
  const input = command(b, "", { draft_revision: 1, target: point(0, 0), compared: true });
  expect(await apply(b, input)).toMatchObject(stale);
  await f.run(b.job);
  await f.sql`update projects set status='OUTLINE' where id=${b.w.project}`;
  expect(await apply(b, input)).toMatchObject(stale);
  expect((await changes(b)).list).toHaveLength(0);
  expect(await read(b)).toMatchObject({ draftRevision: 1, draftContentTemp: null });
});

it("已有采纳后再次选择建议，两次原稿独立，手改与清空不记新采纳", async () => {
  const { b, input } = await prepare();
  expect((await apply(b, { ...input, source: point(0, 3) })).status).toBe(201);
  const text = "门雪🦊影后";
  expect(await read(b)).toMatchObject({ draftContentTemp: text, draftSources: null });
  expect(
    (await b.send(b.input("rewrite", "改写第二段", 3, { scope: "selection", selection: point(2, 3) }))).status
  ).toBe(200);
  const next = (await b.tasks()).find((t) => t.id !== b.id);
  if (!next) throw new Error("缺少第二份委托");
  await f.run({ ...b.job, writerTaskId: next.writer_task_id }, { content: "又见🔑" });
  const out = await apply(
    b,
    command(b, text, {
      draft_revision: 3,
      writing_id: next.id.toUpperCase(),
      target: point(2, 3),
      source: point(1, 3)
    })
  );
  expect(out.status).toBe(201);
  expect(await read(b)).toMatchObject({
    draftContentTemp: "门雪见🔑影后",
    draftRevision: 4,
    draftSources: null
  });
  const pre = receipt.parse(out.body).data.before_version_id;
  expect(await f.request(b.w, original(b) + "/" + pre)).toMatchObject({
    body: {
      data: {
        original: { content: text },
        source_ranges: [{ start: 0, end: 5, source: "unknown" }]
      }
    }
  });
  const saved = (await changes(b)).list;
  expect(saved.map((a) => a.writing_id)).toEqual([b.id, next.id]);
  expect(saved[1]?.before_version_id).toBe(pre);
  if (!saved[0]) throw new Error("未找到第一次采纳的原件");
  expect(saved[0].before_version_id).not.toBe(pre);
  expect(await f.request(b.w, original(b) + "/" + saved[0].before_version_id)).toMatchObject({
    body: { data: { original: { content: "门🔑后" } } }
  });
  expect((await b.edit("雨停了。", 4)).status).toBe(200);
  expect((await b.edit("", 5)).status).toBe(200);
  expect(await read(b)).toMatchObject({ draftContentTemp: "", draftRevision: 6 });
  expect((await changes(b)).list).toEqual(saved);
  expect(await f.request(await f.relogin(b.w), history(b))).toMatchObject({
    status: 200,
    body: {
      data: {
        draft: { draft_revision: 6, draft_content_temp: "" },
        last_adoption: { draft_revision: 4, writing_id: next.id, before_version_id: pre }
      }
    }
  });
});

it("原文相同也不把浏览当成采用，明确采用后才留记录且收尾稿不标记建议片段", async () => {
  const { b, input } = await prepare("门🦊后");
  expect((await read(b))?.draftSources).toEqual([{ source: "author", start: 0, end: 3 }]);
  expect((await changes(b)).list).toHaveLength(0);
  expect((await apply(b, input)).status).toBe(201);
  const target = { kind: "manuscript" as const, materialId: b.chapter, projectId: b.w.project };
  const end = await f.tx(b.w, async (tx) => {
    const page = await tx.materials.listHistory(target, { limit: 20 });
    const point = page.items.find((item) => item.operation === "day_end");
    if (!point?.snapshotId) throw new Error("缺少新收尾稿");
    return tx.materials.readSnapshot(target, point.snapshotId);
  });
  const current = await read(b);
  expect(current?.draftSources).toBeNull();
  expect((await changes(b)).list.map((item) => item.writing_id)).toEqual([b.id]);
  expect(end?.original).toMatchObject({ content: "门🦊后", revision: 3 });
  expect(end?.sourceRanges).toEqual([{ start: 0, end: 3, source: "unknown" }]);
});

it("另一窗口先保存正文，迟到采纳不写留稿，冲突回放在作品删除后不可见", async () => {
  const { b, input } = await prepare();
  const spy = vi.spyOn(PgMaterialRepository.prototype, "lockCatalog");
  let edited = false;
  spy.mockImplementationOnce(async function (this: PgMaterialRepository, id, mode) {
    const v = await this.lockCatalog(id, mode);
    // 原键可见性预检后的最终事务，目录锁尚未取得时第二个窗口完成手改。
    spy.mockImplementationOnce(async function (this: PgMaterialRepository, p, m) {
      if (m !== "update") throw new Error("目录未先取更新锁");
      edited = (await b.edit("新写的结尾", 2)).status === 200;
      return this.lockCatalog(p, m);
    });
    return v;
  });
  const op = key();
  try {
    expect(await apply(b, input, op)).toMatchObject({
      status: 409,
      body: { error_code: "chapter.draft_revision_conflict" }
    });
    expect(edited).toBe(true);
  } finally {
    spy.mockRestore();
  }
  expect(await read(b)).toMatchObject({ draftContentTemp: "新写的结尾", draftRevision: 3 });
  expect((await changes(b)).list).toHaveLength(0);
  await f.sql`update projects set deleted_at=now() where id=${b.w.project}`;
  const r = await apply(b, input, op);
  expect(r.status).toBe(404);
  expect(JSON.stringify(r.body)).not.toContain("新写的结尾");
});

it("采纳记录只保留关系与版本，不持久化替换区间", async () => {
  const columns = await f.appSql<
    { column_name: string }[]
  >`select column_name from information_schema.columns where table_schema='public' and table_name='draft_adoptions'`;
  const names = columns.map((row) => row.column_name);
  expect(names).toContain("writing_id");
  expect(names).toContain("before_version_id");
  expect(names.filter((name) => /^(source_|target_|action$|compared$)/u.test(name))).toEqual([]);
});

it("表权限拒绝覆盖采纳记录，直接使用主动留稿也不能伪装操作前原件", async () => {
  const { b, input } = await prepare();
  const save = await f.request(
    b.w,
    original(b),
    { chapter_revision: 1, draft_revision: 2, git_ref: null },
    "material.version.create:" + uuid()
  );
  expect(save.status).toBe(201);
  const manual = z.object({ data: z.object({ id: z.uuid() }) }).parse(save.body).data.id;
  const owner = b.w;
  await expect(
    f.tx(owner, (tx) =>
      tx.materials.recordAdoption({
        id: uuid(),
        userId: owner.userId,
        tenantId: owner.tenantId,
        chapterId: b.chapter,
        projectId: owner.project,
        beforeVersionId: manual,
        chapterRevision: 1,
        draftRevision: 2,
        resultRevision: 3,
        writingId: b.id
      })
    )
  ).rejects.toMatchObject({ cause: { code: "42501" } });
  expect((await changes(b)).list).toHaveLength(0);
  const response = await apply(b, input);
  expect(response.status).toBe(201);
  const adoption = receipt.parse(response.body).data.adoption_id;
  await expect(
    f.appSql.begin(async (tx) => {
      await tx`select set_config('app.tenant_id',${owner.tenantId},true),set_config('app.user_id',${owner.userId},true)`;
      await tx`update draft_adoptions set result_revision=result_revision where id=${adoption}`;
    })
  ).rejects.toMatchObject({ code: "42501" });
  expect((await changes(b)).list).toHaveLength(1);
});
