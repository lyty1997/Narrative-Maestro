/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：按两种登录身份核对外部候选与原稿、撤权后采纳及版本竞争。
 */

import { createHash } from "node:crypto";
import { afterAll, beforeAll, it, expect, vi } from "vitest";
import { z } from "zod";
import {
  ChapterWorkbenchSchema,
  CliContributionReceiptSchema,
  CliGrantSchema,
  createUuidV7 as uuid,
  DraftAdoptionReceiptSchema,
  type CliKind
} from "@narrative-maestro/shared";
import { PgMaterialRepository } from "../../packages/core/src/repositories/pg/material-repository.ts";
import { manuscriptCopy } from "../../packages/core/src/services/material-snapshot.ts";
import { loadAppConfig } from "../../apps/api/src/config/env.ts";
import { openAuthorFixture, type AuthorBook, type AuthorFixture } from "./author-fixture.ts";
import { openCliFixture, pairing, type CliFixture } from "./cli-fixture.ts";

let f: AuthorFixture, cli: CliFixture;
beforeAll(async () => {
  cli = await openCliFixture();
  f = await openAuthorFixture(undefined, undefined, () => ({
    config: loadAppConfig({ NODE_ENV: "test", LOCAL_CLI_ENABLED: "true" }),
    valkeyClient: cli.valkeyClient,
    cliService: cli.cliService
  }));
});
afterAll(async () => {
  await Promise.all([f.close(), cli.close()]);
});

const manuscript = "门🔑后\r\n原来的结局。  ";
const digest = (text: string) => createHash("sha256").update(text).digest("hex");
const op = () => "chapter.draft.adopt:" + uuid();
const adopted = z.object({ data: DraftAdoptionReceiptSchema });
const stale = { status: 409, body: { error_code: "director.proposal_stale" } };
const invisible = { status: 404, body: { error_code: "cli.resource_not_found" } };
const ref = "f".repeat(40);

async function prepare(
  opts: { who?: AuthorBook; n?: number; published?: boolean; extra?: string; noDraft?: boolean } = {}
) {
  const who = opts.who ?? (await f.author()),
    id = uuid(),
    n = opts.n ?? 1;
  const root = "/api/v1/chapters/" + id,
    history = root + "/workbench?include_adoptions=true",
    path = root + "/draft/adoptions";
  await f.sql`insert into chapters(id,tenant_id,project_id,volume_id,title,chapter_number)
 values(${id},${who.tenantId},${who.project},${who.volume},'渡口',${n})`;
  const revision = opts.published ? 3 : 1;
  const file = opts.published ? ref : null;
  if (opts.published) {
    const version = uuid(),
      rule = uuid();
    await f.sql`update chapters set status='APPROVED',git_ref=${ref},revision=3 where id=${id}`;
    await f.sql`insert into chapter_versions(id,tenant_id,project_id,chapter_id,git_ref,source,created_by_user_id)
    values(${version},${who.tenantId},${who.project},${id},${ref},'author',${who.userId})`;
    f.files.set(
      who.project + ":chapters/v01/ch" + String(n).padStart(3, "0") + ".md:" + ref,
      "早先定下的结局。"
    );
    await f.sql`insert into chapter_decisions(id,tenant_id,project_id,chapter_id,user_id,version_id,git_ref,mode)
    values(${uuid()},${who.tenantId},${who.project},${id},${who.userId},${version},${ref},'direct')`;
    await f.tx(who, async (db) => {
      await db.rules.insertRule({
        id: rule,
        tenantId: who.tenantId,
        projectId: who.project,
        volumeId: who.volume,
        chapterNumber: n,
        detailedOutline: "保住旧稿",
        writingConstraints: {},
        hookDesign: {}
      });
      await db.reviewReports.insertReport({
        id: uuid(),
        tenantId: who.tenantId,
        projectId: who.project,
        chapterId: id,
        reviewedChapterRevision: 2,
        reviewedGitRef: ref,
        reviewedRuleId: rule,
        reviewedRuleRevision: 1,
        reviewedAuthorIntentIds: [],
        conclusion: "pass",
        overallRecommendation: "continue",
        issues: []
      });
    });
  }
  const fixed = { chapter_revision: revision, base_git_ref: file };
  const edit = (draft_content_temp: string, draft_revision: number, actor = who) =>
    f.request(
      actor,
      root + "/draft",
      {
        ...fixed,
        draft_revision,
        draft_content_temp,
        draft_session_id: uuid(),
        client_updated_at: new Date().toISOString()
      },
      undefined,
      "PATCH"
    );
  if (!opts.noDraft) expect((await edit(manuscript, 1)).status).toBe(200);
  const p = pairing();
  const materials = opts.noDraft ? [] : [{ kind: "draft", id, revision: 2 }];
  if (opts.extra) materials.push({ kind: "draft", id: opts.extra, revision: 2 });
  const grants = who.p + "/cli-grants";
  const created = await f.request(
    who,
    grants,
    {
      pair_code: p.code,
      question: "另拟一个结局",
      chapter_id: id,
      materials,
      allow: opts.noDraft ? ["draft"] : ["draft", "discussion", "review_note"]
    },
    "cli.grant.create:" + uuid()
  );
  expect(created.status).toBe(201);
  const grant = z.object({ data: CliGrantSchema }).parse(created.body).data;
  const revoke = () =>
    f.request(who, grants + "/" + grant.grant_id + "/revoke", {}, "cli.grant.revoke:" + uuid());
  async function send(text: string, kind: CliKind = "draft") {
    const submitted = await cli.cli(
      p.secret,
      "contributions",
      { kind, text, basis_id: grant.basis_id },
      "cli.contribution.create:" + uuid()
    );
    expect(submitted.status).toBe(201);
    return z.object({ data: CliContributionReceiptSchema }).parse(submitted.body).data.contribution_id;
  }
  const input = (cli_contribution_id: string) => ({
    ...fixed,
    cli_contribution_id,
    draft_session_id: uuid(),
    draft_revision: opts.noDraft ? 1 : 2,
    base_sha256: digest(opts.noDraft ? (opts.published ? "早先定下的结局。" : "") : manuscript),
    source: { start: 1, end: 2 },
    target: { start: 1, end: 2 },
    action: "replace"
  });
  const apply = (body: unknown, key = op(), user = who) => f.request(user, path, body, key);
  const at = async (user = who) =>
    z.object({ data: ChapterWorkbenchSchema }).parse((await f.request(user, history)).body).data;
  const rows = () =>
    f.appSql.begin(async (tx) => {
      await tx`select set_config('app.tenant_id',${who.tenantId},true),set_config('app.user_id',${who.userId},true)`;
      return tx`select writing_id,cli_contribution_id,before_version_id,result_revision from draft_adoptions where chapter_id=${id} order by result_revision`;
    });
  const original = async (user: AuthorBook, point: string) =>
    f.request(user, who.p + "/materials/manuscript/" + id + "/versions/" + point);
  return { who, id, path, edit, send, apply, at, rows, original, input, revoke, secret: p.secret };
}

it("只采用第二份中的一个字。撤权和重登不影响已交付结果，审核报告和定稿仍只指向旧版本", async () => {
  const b = await prepare({ published: true });
  const start = await b.at();
  expect(start.approval).toMatchObject({ mode: "direct", version_id: start.current_version_id });
  expect(start.report?.reviewed_git_ref).toBe(ref);
  const rejected = await b.send("另一个结局。"),
    chosen = await b.send("雪🦊影");
  expect(rejected).not.toBe(chosen);
  expect((await b.revoke()).status).toBe(200);
  expect((await cli.cli(b.secret)).status).toBe(401);
  expect(await b.at()).toEqual(start);
  const key = op(),
    body = b.input(chosen);
  const saved = await b.apply(body, key);
  expect(saved.status).toBe(201);
  const value = adopted.parse(saved.body).data;
  const owner = await f.relogin(b.who);
  expect((await b.apply(body, key)).status).toBe(401);
  expect(await b.apply(body, key, owner)).toMatchObject({ status: 201, body: { data: value } });
  expect(await b.apply({ ...body, cli_contribution_id: rejected }, key, owner)).toMatchObject({
    status: 409,
    body: { error_code: "request.idempotency_conflict" }
  });
  expect((await cli.cli(b.secret)).status).toBe(401);
  const now = await b.at(owner),
    result = manuscript.replace("🔑", "🦊");
  expect(now.draft).toMatchObject({ draft_content_temp: result, draft_revision: 3 });
  const last = {
    adoption_id: value.adoption_id,
    cli_contribution_id: chosen,
    before_version_id: value.before_version_id,
    chapter_revision: 3,
    draft_revision: 3
  };
  expect(now).toEqual({ ...start, draft: now.draft, last_adoption: last });
  expect(await b.rows()).toEqual([
    {
      writing_id: null,
      cli_contribution_id: chosen,
      before_version_id: value.before_version_id,
      result_revision: 3
    }
  ]);
  expect(await b.original(owner, value.before_version_id)).toMatchObject({
    body: { data: { original: { content: manuscript } } }
  });
  expect((await f.tx(owner, (tx) => tx.chapters.findChapterById(b.id)))?.draftSources).toBeNull();
  expect((await b.edit(manuscript, 3, owner)).status).toBe(200);
  expect((await b.edit("", 4, owner)).status).toBe(200);
  const empty = await b.at(owner);
  expect(empty.draft.draft_content_temp).toBe("");
  expect(empty).toEqual({ ...now, draft: empty.draft });
  expect(await b.rows()).toHaveLength(1);
});

it("讨论、意见、他书、同书别章、匿名或 CLI 凭据均不能替作者选稿，引用只能二选一", async () => {
  const b = await prepare(),
    stranger = await prepare();
  const chosen = await b.send("新文字"),
    body = b.input(chosen);
  const discussion = await b.send("建议", "discussion"),
    review = await b.send("意见", "review_note");
  expect((await cli.cli(b.secret, "draft/adoptions", body, op())).status).toBe(404);
  expect((await b.revoke()).status).toBe(200);
  const alt = await prepare({ who: b.who, n: 2 });
  for (const id of [
    uuid(),
    discussion,
    review,
    await alt.send("一章", "draft"),
    await stranger.send("他人原文")
  ]) {
    expect(await b.apply(b.input(id))).toMatchObject(invisible);
  }
  expect((await b.apply({ ...body, writing_id: uuid() })).status).toBe(400);
  expect((await b.apply({ ...body, cli_contribution_id: undefined })).status).toBe(400);
  expect((await b.apply(body, op(), stranger.who)).status).toBe(404);
  expect((await f.request({ ...b.who, cookie: "" }, b.path, body, op())).status).toBe(401);
  expect((await b.at()).last_adoption).toBeNull();
  expect(await b.rows()).toHaveLength(0);
});

it("旧稿晚到或用新版号重交，均无法把已改回原文的手稿当作初稿", async () => {
  const b = await prepare();
  const input = b.input(await b.send("雪🦊影"));
  expect((await b.edit("另一稿", 2)).status).toBe(200);
  expect((await b.edit(manuscript, 3)).status).toBe(200);
  expect(await b.apply(input)).toMatchObject({
    status: 409,
    body: { error_code: "chapter.draft_revision_conflict" }
  });
  expect(await b.apply({ ...input, draft_revision: 4 })).toMatchObject(stale);
  expect(await b.rows()).toHaveLength(0);
  expect((await b.at()).draft.draft_content_temp).toBe(manuscript);
});

it("作者勾选的另章发生变化，只能对照，即使目标章版本未变", async () => {
  const a = await prepare();
  expect((await a.revoke()).status).toBe(200);
  const b = await prepare({ who: a.who, n: 2, extra: a.id });
  const input = b.input(await b.send("守门人"));
  expect((await a.edit("改了上一章", 2)).status).toBe(200);
  expect(await b.apply(input)).toMatchObject(stale);
  expect(await b.rows()).toHaveLength(0);
});

it("整章未对比和选区越界均拒绝，两份候选在两个窗口只能生效一份", async () => {
  const b = await prepare();
  const first = b.input(await b.send("雪🦊影")),
    second = b.input(await b.send("梦🔔断"));
  expect(await b.apply({ ...first, source: { start: 0, end: 4 } })).toMatchObject(stale);
  expect(await b.apply({ ...first, target: { start: 0, end: Array.from(manuscript).length } })).toMatchObject(
    stale
  );
  const pair = await Promise.all([b.apply(first), b.apply(second)]);
  expect(pair.map((x) => x.status).sort()).toEqual([201, 409]);
  const winner = pair[0].status === 201 ? first : second;
  const text = winner === first ? "🦊" : "🔔";
  const current = await b.at();
  expect(current.draft.draft_content_temp).toBe(manuscript.replace("🔑", text));
  expect(current.last_adoption).toMatchObject({ cli_contribution_id: winner.cli_contribution_id });
  expect(await b.rows()).toHaveLength(1);
});

it("即使有作者登录，仅启用本机协作的应用允许外部建议采纳，缺少正确的防伪令牌也拒绝", async () => {
  const b = await prepare(),
    id = await b.send("另拟开头。");
  const disabled = await openAuthorFixture();
  try {
    expect(await disabled.request(b.who, b.path, b.input(id), op())).toMatchObject(invisible);
    expect((await f.request(b.who, b.path, b.input(id), op(), "POST", "expired")).status).toBe(403);
    expect(await b.rows()).toHaveLength(0);
    expect((await b.at()).draft.draft_content_temp).toBe(manuscript);
  } finally {
    await disabled.close();
  }
});

it.each([true, false])(
  "没存过工作稿时先对照，原件区分正式文件与空白起稿 (有正式版 %s)",
  async (published) => {
    const b = await prepare({ published, noDraft: true });
    const text = published ? "早先定下的结局。" : "";
    const id = await b.send("潮起了。");
    const body = {
      ...b.input(id),
      source: { start: 0, end: 4 },
      target: { start: 0, end: Array.from(text).length }
    };
    expect(await b.apply(body)).toMatchObject(stale);
    expect(await b.apply({ ...body, base_sha256: digest("别的版本"), compared: true })).toMatchObject(stale);
    const result = await b.apply({ ...body, compared: true });
    expect(result.status).toBe(201);
    const { before_version_id } = adopted.parse(result.body).data;
    expect((await b.at()).draft.draft_content_temp).toBe("潮起了。");
    expect(await b.original(b.who, before_version_id)).toMatchObject({
      body: { data: { original: { content: published ? text : null, has_unpublished_draft: false } } }
    });
    expect(await b.rows()).toHaveLength(1);
  }
);

it("数据库复核候选所属的作者和章节，拒绝把讨论、审阅或他章交付改作本章采纳", async () => {
  const b = await prepare(),
    w = b.who,
    outsider = await prepare();
  const before = await f.tx(w, async (tx) => {
    const current = await tx.chapters.findChapterById(b.id);
    if (!current) throw new Error("缺少原稿");
    return tx.materials.retain({
      tenantId: w.tenantId,
      userId: w.userId,
      ...manuscriptCopy(current),
      operation: "before_replace",
      name: null,
      traceId: uuid()
    });
  });
  const note = await b.send("想法", "discussion"),
    review = await b.send("检查", "review_note");
  expect((await b.revoke()).status).toBe(200);
  const other = await prepare({ who: w, n: 2 });
  for (const cliContributionId of [note, review, await other.send("另一章"), await outsider.send("另一人")]) {
    await expect(
      f.tx(w, (tx) =>
        tx.materials.recordAdoption({
          id: uuid(),
          tenantId: w.tenantId,
          userId: w.userId,
          projectId: w.project,
          chapterId: b.id,
          cliContributionId,
          beforeVersionId: before.id,
          chapterRevision: 1,
          draftRevision: 2,
          resultRevision: 3
        })
      )
    ).rejects.toMatchObject({ cause: { code: "42501" } });
  }
  expect(await b.rows()).toHaveLength(0);
});

it.each([1, 8])(
  "可见性预检之后作者已失去成员资格，即使是已收建议或版本 %i 冲突也隐藏",
  async (draft_revision) => {
    const b = await prepare({ noDraft: true }),
      id = await b.send("题记");
    await b.revoke();
    const input = { ...b.input(id), draft_revision, target: { start: 0, end: 0 }, compared: true };
    const spy = vi.spyOn(PgMaterialRepository.prototype, "lockCatalog");
    let removed = false;
    spy.mockImplementationOnce(async function (this: PgMaterialRepository, id, mode) {
      const read = await this.lockCatalog(id, mode);
      spy.mockImplementationOnce(async function (this: PgMaterialRepository, p, m) {
        if (m !== "update") throw new Error("最终事务未按顺序取得目录锁");
        const deleted =
          await f.sql`DELETE FROM tenant_members WHERE tenant_id=${b.who.tenantId} AND user_id=${b.who.userId} RETURNING user_id`;
        removed = deleted.length === 1;
        return this.lockCatalog(p, m);
      });
      return read;
    });
    try {
      const response = await b.apply(input);
      expect(removed).toBe(true);
      expect(JSON.stringify(response.body)).not.toMatch(/draft_content_temp|题记|before_version_id/u);
      expect(response).toMatchObject({ status: 404, body: { error_code: "chapter.not_found" } });
    } finally {
      spy.mockRestore();
    }
    expect(await b.rows()).toHaveLength(0);
    expect(
      (await f.sql`SELECT draft_content_temp FROM chapters WHERE id=${b.id}`)[0]?.["draft_content_temp"]
    ).toBeNull();
  }
);

it("原件落库前仍保护当次成员资格。业务连接没有修改成员表的权限", async () => {
  const b = await prepare({ noDraft: true });
  const input = { ...b.input(await b.send("借火")), target: { start: 0, end: 0 }, compared: true };
  await b.revoke();
  const [rights] =
    await f.appSql`SELECT has_any_column_privilege(current_user,'tenant_members','UPDATE') AS editable`;
  expect(rights?.["editable"]).toBe(false);
  const spy = vi.spyOn(PgMaterialRepository.prototype, "retain");
  let protectedRow = false;
  spy.mockImplementationOnce(async function (this: PgMaterialRepository, item) {
    await expect(
      f.sql`SELECT FROM tenant_members WHERE tenant_id=${b.who.tenantId} AND user_id=${b.who.userId} FOR UPDATE NOWAIT`
    ).rejects.toMatchObject({ code: "55P03" });
    protectedRow = true;
    return this.retain(item);
  });
  try {
    const response = await b.apply(input);
    expect(protectedRow).toBe(true);
    expect(response.status).toBe(201);
  } finally {
    spy.mockRestore();
  }
  expect(await b.rows()).toHaveLength(1);
});

it("资格锁仅核对当前事务本人，不允许系统连接绕过或借用别的成员", async () => {
  const who = await f.author(),
    someone = await f.author();
  await expect(f.sql`SELECT public.lock_draft_adoption_owner()`).rejects.toMatchObject({ code: "42501" });
  expect(await f.tx(who, (tx) => tx.materials.lockAdoptionOwner())).toBe(true);
  const [result] = await f.appSql.begin(async (tx) => {
    await tx`select set_config('app.tenant_id',${who.tenantId},true),set_config('app.user_id',${someone.userId},true)`;
    return tx`select public.lock_draft_adoption_owner() as visible`;
  });
  expect(result?.["visible"]).toBe(false);
});
