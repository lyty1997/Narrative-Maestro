/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：从已登录作者的工作台核实当前定稿、工作稿、审核原件与失效证据。
 */

import { beforeAll, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { createUuidV7 as uuid, ChapterWorkbenchSchema } from "@narrative-maestro/shared";
import { openAuthorFixture, type AuthorFixture, type AuthorBook } from "./author-fixture.ts";

let f: AuthorFixture;
beforeAll(async () => {
  f = await openAuthorFixture();
  return f.close;
});
const A = "a".repeat(40),
  B = "b".repeat(40),
  C = "c".repeat(40);
async function book(w: AuthorBook, n = 1) {
  const id = uuid(),
    root = "/api/v1/chapters/" + id,
    rule = uuid();
  await f.sql`insert into chapters(id,tenant_id,project_id,volume_id,title,chapter_number,status,revision)
   values(${id},${w.tenantId},${w.project},${w.volume},'渡口',${n},'APPROVED',2)`;
  await f.tx(w, (db) =>
    db.rules.insertRule({
      id: rule,
      tenantId: w.tenantId,
      projectId: w.project,
      volumeId: w.volume,
      chapterNumber: n,
      detailedOutline: "留一封信",
      writingConstraints: {},
      hookDesign: {}
    })
  );
  const workbench = () => f.request(w, root + "/workbench");
  async function version(ref: string, text: string) {
    const version = uuid();
    await f.sql`update chapters set git_ref=${ref},revision=revision+1 where id=${id}`;
    await f.sql`insert into chapter_versions(id,tenant_id,project_id,chapter_id,git_ref,source,created_by_user_id)
    values(${version},${w.tenantId},${w.project},${id},${ref},${ref === C ? "revert" : "author"},${w.userId})`;
    f.files.set(w.project + ":chapters/v01/ch" + String(n).padStart(3, "0") + ".md:" + ref, text);
    return version;
  }
  async function choose(
    mode: "direct" | "imported" | "invalidated",
    versionId: string,
    ref: string,
    invalidates?: string
  ) {
    const decision = uuid();
    await f.sql`insert into chapter_decisions(id,tenant_id,project_id,chapter_id,user_id,version_id,git_ref,mode,invalidates_id)
     values(${decision},${w.tenantId},${w.project},${id},${w.userId},${versionId},${ref},${mode},${invalidates ?? null})`;
    return decision;
  }
  const report = (ref: string) =>
    f.tx(w, (db) =>
      db.reviewReports.insertReport({
        id: uuid(),
        tenantId: w.tenantId,
        projectId: w.project,
        chapterId: id,
        reviewedChapterRevision: 2,
        reviewedGitRef: ref,
        reviewedRuleId: rule,
        reviewedRuleRevision: 1,
        reviewedAuthorIntentIds: [],
        conclusion: "pass",
        overallRecommendation: "continue",
        issues: []
      })
    );
  return { id, root, workbench, version, choose, report };
}
describe("工作台按准确正式版本判断当前作者批准", () => {
  it("已批 A，再存 B 及核对 B 的报告，不更换 A。旧式换版 B 后取回历史 A 不改变缺口，批准只指向 B", async () => {
    const w = await f.author(),
      x = await book(w),
      a = await x.version(A, "师父已死。");
    const decision = await x.choose("direct", a, A);
    const confirmed = {
      current_version_id: a,
      git_ref: A,
      approval: { id: decision, mode: "direct", version_id: a, review_report_id: null },
      pending_reason: null
    };
    expect(await x.workbench()).toMatchObject({
      status: 200,
      cache: "no-store",
      body: {
        data: {
          ...confirmed,
          project_id: w.project,
          chapter_id: x.id,
          catalog_revision: 2,
          story_order_revision: 2,
          chapter_revision: 3,
          draft: { has_unpublished_draft: false },
          report: null,
          review: null,
          unresolved: []
        }
      }
    });
    const draft = "师父获救。🔑\r\n ";
    expect(
      (
        await f.request(
          w,
          x.root + "/draft",
          {
            draft_revision: 1,
            chapter_revision: 3,
            base_git_ref: A,
            draft_content_temp: draft,
            draft_session_id: uuid(),
            client_updated_at: new Date().toISOString()
          },
          undefined,
          "PATCH"
        )
      ).status
    ).toBe(200);
    const active = {
      draft_content_temp: draft,
      draft_revision: 2,
      draft_base_chapter_revision: 3,
      draft_base_git_ref: A
    };
    expect((await x.workbench()).body).toMatchObject({ data: { ...confirmed, draft: active } });
    // 固定 B 的审核结果，隔离新送审命令。未切换正式版时不得挪给 A。
    const report = await x.report(B);
    expect((await x.workbench()).body).toMatchObject({ data: { ...confirmed, draft: active, report: null } });
    const b = await x.version(B, draft);
    const gap = {
      current_version_id: b,
      git_ref: B,
      report: { id: report.id, reviewed_git_ref: B },
      approval: null,
      pending_reason: "not_approved",
      draft: active
    };
    expect((await x.workbench()).body).toMatchObject({ data: gap });
    expect((await f.request(w, x.root + "/versions/" + A)).body).toMatchObject({
      data: { content_markdown: "师父已死。" }
    });
    expect((await x.workbench()).body).toMatchObject({ data: gap });
    await f.sql`update chapters set status='USER_REVIEW' where id=${x.id}`;
    const approved = await f.request(
      w,
      x.root + "/review-decisions",
      { review_report_id: report.id, chapter_revision: 4, decision: "APPROVED" },
      "chapter.review.decision.create:" + uuid()
    );
    expect(approved.status).toBe(200);
    expect((await x.workbench()).body).toMatchObject({
      data: {
        ...gap,
        approval: { mode: "reviewed", version_id: b, review_report_id: report.id },
        pending_reason: null
      }
    });
    const c = await x.version(C, "师父已死。");
    expect((await x.workbench()).body).toMatchObject({
      data: {
        current_version_id: c,
        git_ref: C,
        approval: null,
        pending_reason: "not_approved",
        draft: active,
        report: null
      }
    });
    expect((await f.request(w, x.root + "?include_content=true")).body).toMatchObject({
      data: { content_markdown: "师父已死。" }
    });
  });
  it("空章、只有引用、同章未批准、旧作确认、失效逐项可区分，同提交另一章无份", async () => {
    const w = await f.author(),
      x = await book(w),
      y = await book(w, 2);
    expect((await x.workbench()).body).toMatchObject({
      data: { current_version_id: null, approval: null, pending_reason: "no_version" }
    });
    await f.sql`update chapters set git_ref=${A} where id=${x.id}`;
    await x.report(A);
    expect((await x.workbench()).body).toMatchObject({
      data: {
        current_version_id: null,
        approval: null,
        pending_reason: "version_unverified",
        git_ref: A,
        report: null
      }
    });
    const a = await x.version(A, "原文");
    const b = await y.version(A, "另一章");
    const decision = await x.choose("imported", a, A);
    expect((await x.workbench()).body).toMatchObject({
      data: { approval: { id: decision, mode: "imported", version_id: a }, pending_reason: null }
    });
    expect((await y.workbench()).body).toMatchObject({
      data: { current_version_id: b, approval: null, pending_reason: "not_approved" }
    });
    await x.choose("invalidated", a, A, decision);
    expect((await x.workbench()).body).toMatchObject({
      data: { current_version_id: a, approval: null, pending_reason: "invalidated" }
    });
    expect((await f.request(w, x.root + "/versions/" + A)).body).toMatchObject({
      data: { content_markdown: "原文" }
    });
  });
  it("换版并隐藏旧报告发生在两次读取之间，工作台仍给同一快照", async () => {
    const w = await f.author(),
      x = await book(w),
      a = await x.version(A, "师父已死。");
    const b = uuid(),
      report = await x.report(A);
    await x.choose("direct", a, A);
    await f.sql`insert into chapter_versions(id,tenant_id,project_id,chapter_id,git_ref,source,created_by_user_id)
   values(${b},${w.tenantId},${w.project},${x.id},${B},'author',${w.userId})`;
    // 只在本用例的隔离数据库阻塞报告查询，观察到等待关系才切换，避免用延迟假设顺序。
    const { pending } = await f.sql.begin(async (sql) => {
      await sql`lock table review_reports in access exclusive mode`;
      const pending = x.workbench();
      await vi.waitFor(
        async () => {
          const [row] = await sql<{ blocked: boolean }[]>`select exists(
          select from pg_locks where relation='review_reports'::regclass and not granted
          and pg_backend_pid()=any(pg_blocking_pids(pid))) blocked`;
          expect(row?.blocked).toBe(true);
        },
        { interval: 10, timeout: 3000 }
      );
      await sql`update chapters set git_ref=${B},revision=revision+1 where id=${x.id}`;
      await sql`update review_reports set deleted_at=now() where id=${report.id}`;
      return { pending };
    });
    expect(await pending).toMatchObject({
      status: 200,
      body: {
        data: { current_version_id: a, git_ref: A, approval: { version_id: a }, report: { id: report.id } }
      }
    });
    expect((await x.workbench()).body).toMatchObject({
      data: { current_version_id: b, git_ref: B, approval: null, report: null }
    });
    expect(
      await f.tx({ ...w, userId: uuid() }, (tx) => tx.chapterVersions.readCurrentApproval(x.id))
    ).toBeNull();
    await f.sql`update chapters set deleted_at=now() where id=${x.id}`;
    expect((await x.workbench()).status).toBe(404);
  });
  it("失效只针对指定决定，晚到的别版报告不顶替本版，读取无写入且回执不能自相矛盾", async () => {
    const w = await f.author(),
      x = await book(w),
      a = await x.version(A, "原文");
    const valid = await x.choose("direct", a, A);
    const later = await x.choose("imported", a, A);
    await x.choose("invalidated", a, A, later);
    const same = await x.report(A);
    await x.report(B);
    const before = () => f.sql`select
      (select count(*) from event_store where project_id=${w.project}) events,
      (select count(*) from chapter_decisions where project_id=${w.project}) decisions,
      (select count(*) from llm_usage_events where project_id=${w.project}) usage,
      (select count(*) from idempotency_keys where tenant_id=${w.tenantId}) receipts,
      (select count(*) from review_reports where project_id=${w.project}) reports,
      (select to_jsonb(c) from chapters c where c.id=${x.id}) chapter`;
    const initial = await before();
    const value = z.object({ data: ChapterWorkbenchSchema }).parse((await x.workbench()).body).data;
    expect(value).toMatchObject({
      approval: { id: valid, mode: "direct", version_id: a },
      report: { id: same.id }
    });
    expect(await before()).toEqual(initial);
    const legacy = {
      review: { version_id: null, progress: { status: "legacy_unresolved" } },
      unresolved: ["legacy_review"]
    };
    expect(ChapterWorkbenchSchema.safeParse({ ...value, ...legacy }).success).toBe(true);
    for (const forged of [
      { ...legacy, unresolved: [] },
      { ...legacy, unresolved: ["legacy_review", "legacy_review"] },
      { approval: { ...value.approval, version_id: uuid() } },
      { draft: { ...value.draft, chapter_id: uuid() } },
      { report: { ...value.report, reviewed_git_ref: B } },
      { pending_reason: "not_approved" },
      { ...legacy, review: { ...legacy.review, version_id: a } },
      { unresolved: ["review_failed"] }
    ])
      expect(ChapterWorkbenchSchema.safeParse({ ...value, ...forged }).success).toBe(false);
  });
  it("身份不可伪造，跨作者、删除、未登录与坏 ID 均不回正文或证据", async () => {
    const w = await f.author(),
      other = await f.author(),
      x = await book(w),
      a = await x.version(A, "原文");
    const decision = await x.choose("direct", a, A);
    const link = x.root + "/workbench";
    expect((await f.request({ ...w, cookie: "" }, link)).status).toBe(401);
    expect((await f.request(w, "/api/v1/chapters/not-an-id/workbench")).status).toBe(404);
    const stolen = await f.request(other, link + "?user_id=" + w.userId);
    expect(stolen).toMatchObject({
      status: 404,
      cache: "no-store",
      body: { error_code: "chapter.not_found" }
    });
    expect(JSON.stringify(stolen.body)).not.toContain(decision);
    await f.sql`update projects set deleted_at=now() where id=${w.project}`;
    expect(await x.workbench()).toMatchObject({
      status: 404,
      cache: "no-store",
      body: { error_code: "chapter.not_found" }
    });
  });
});
