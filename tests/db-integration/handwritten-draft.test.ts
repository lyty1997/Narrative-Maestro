/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：在没有模型、写作计划和预置正文的条件下，经真实会话验证手稿锁、独立在审稿与工作台。
 */

import postgres from "postgres";
import { beforeAll, describe, expect, it } from "vitest";
import { createUuidV7 as uuid } from "@narrative-maestro/shared";
import { openAuthorFixture, type AuthorFixture } from "./author-fixture.ts";
import { idOf, originalText } from "./material-book.ts";

let f: AuthorFixture;
beforeAll(async () => {
  f = await openAuthorFixture();
  return f.close;
});

async function blank() {
  const w = await f.author();
  const created = await f.request(
    w,
    w.p + "/chapters",
    { chapter_number: 1, title: "雾起" },
    "chapter.create:" + uuid()
  );
  expect(created.status).toBe(201);
  const id = idOf(created.body),
    root = "/api/v1/chapters/" + id;
  const view = (db = f) => db.request(w, root + "/workbench");
  const eligibility = () => f.request(w, root + "/workbench?include_draft_eligibility=true");
  const get = (db = f) => db.request(w, root + "/draft");
  const patch = (revision: number, text: string, overrides: Record<string, unknown> = {}) =>
    f.request(
      w,
      root + "/draft",
      {
        draft_revision: revision,
        chapter_revision: 1,
        base_git_ref: null,
        draft_session_id: uuid(),
        draft_content_temp: text,
        client_updated_at: new Date().toISOString(),
        ...overrides
      },
      undefined,
      "PATCH"
    );
  const discard = (revision: number) =>
    f.request(w, root + "/draft/discard", { draft_revision: revision }, "chapter.draft.discard:" + uuid());
  const counts = () => f.sql`select
    (select count(*)::int from chapter_versions where chapter_id=${id}) files,
    (select count(*)::int from llm_usage_events where project_id=${w.project}) calls,
    (select count(*)::int from event_store where project_id=${w.project} and actor_type in ('writer','director','reviewer')) tasks,
    (select count(*)::int from review_reports where project_id=${w.project}) reports`;
  return { w, id, root, view, eligibility, get, patch, discard, counts };
}
async function markLegacyReview(x: Awaited<ReturnType<typeof blank>>) {
  const url = process.env["DATABASE_URL"];
  if (!url) throw Error("需要隔离的数据库");
  const admin = postgres(url, { max: 1 });
  try {
    await admin`insert into legacy_review_unresolved(chapter_id,tenant_id,project_id,chapter_revision,git_ref) values(${x.id},${x.w.tenantId},${x.w.project},2,${ref})`;
  } finally {
    await admin.end();
  }
}
const noDraft = {
  has_unpublished_draft: false,
  draft_content_temp: null,
  draft_base_chapter_revision: null,
  draft_base_git_ref: null
};
const noSideEffects = [{ files: 0, calls: 0, tasks: 0, reports: 0 }];
const ref = "a".repeat(40);
describe("作者从空白手写与续写", () => {
  it("仅本人明确请求才返回工作稿资格，兼容采纳读取，不修改章节和事件", async () => {
    const x = await blank();
    const url = x.root + "/workbench?include_draft_eligibility=";
    expect((await x.view()).body).not.toHaveProperty("data.draft_editable");
    expect((await f.request(x.w, url + "false")).body).not.toHaveProperty("data.draft_editable");
    expect(await f.request(x.w, url + "true&include_adoptions=true")).toMatchObject({
      status: 200,
      body: { data: { draft_editable: true, last_adoption: null, draft: { ...noDraft, draft_revision: 1 } } }
    });
    for (const value of ["1", "true&include_draft_eligibility=false"]) {
      expect(await f.request(x.w, url + value)).toMatchObject({
        status: 400,
        body: { error_code: "request.validation_failed" }
      });
    }
    expect((await f.request(await f.author(), url + "true")).status).toBe(404);
    expect(await x.counts()).toEqual(noSideEffects);
  });
  it("只开页面不写，重启服务回读换行和空稿，明确丢弃才变成无稿", async () => {
    const x = await blank();
    const before = await x.counts();
    expect(before).toEqual(noSideEffects);
    expect(await x.view()).toMatchObject({
      status: 200,
      body: { data: { chapter_revision: 1, git_ref: null, draft: { ...noDraft, draft_revision: 1 } } }
    });
    expect(await x.get()).toMatchObject({ status: 200, body: { data: noDraft } });
    expect((await f.request(x.w, x.w.p + "/materials/manuscript/" + x.id + "/versions")).body).toMatchObject({
      data: []
    });
    const fresh = await x.patch(1, originalText);
    expect(fresh.status).toBe(200);
    const reopen = await openAuthorFixture();
    try {
      const saved = {
        has_unpublished_draft: true,
        draft_revision: 2,
        draft_content_temp: originalText,
        draft_base_chapter_revision: 1,
        draft_base_git_ref: null
      };
      expect(await x.get(reopen)).toMatchObject({ status: 200, body: { data: saved } });
      expect(await x.view(reopen)).toMatchObject({ status: 200, body: { data: { draft: saved } } });
      expect((await x.patch(2, "")).status).toBe(200);
      expect((await x.view(reopen)).body).toMatchObject({
        data: { draft: { ...saved, draft_revision: 3, draft_content_temp: "" } }
      });
      expect(await x.patch(2, "迟到")).toMatchObject({
        status: 409,
        body: { error_code: "chapter.draft_revision_conflict" }
      });
      expect((await x.discard(3)).status).toBe(200);
      expect((await x.get(reopen)).body).toMatchObject({ data: { ...noDraft, draft_revision: 4 } });
      expect((await x.view(reopen)).body).toMatchObject({
        data: { chapter_revision: 1, git_ref: null, draft: noDraft }
      });
    } finally {
      await reopen.close();
    }
    expect(await x.counts()).toEqual(before);
  });
  it.each(["REVIEWING", "REVISING", "BLOCKED", "USER_REVIEW", "APPROVED"])(
    "%s 仅修改工作稿，保留旧文与原状态",
    async (status) => {
      const x = await blank();
      await f.sql`update chapters set status=${status},git_ref=${ref},revision=2 where id=${x.id}`;
      if (status === "REVIEWING") await markLegacyReview(x);
      f.files.set(x.w.project + ":chapters/v01/ch001.md:" + ref, "前一版");
      const options = { chapter_revision: 2, base_git_ref: ref };
      expect((await x.patch(1, originalText, options)).status).toBe(200);
      expect((await x.patch(2, originalText + "续写", options)).status).toBe(200);
      expect(await x.view()).toMatchObject({
        status: 200,
        body: {
          data: {
            chapter_revision: 2,
            git_ref: ref,
            draft: {
              draft_content_temp: originalText + "续写",
              draft_base_chapter_revision: 2,
              draft_base_git_ref: ref,
              draft_revision: 3
            }
          }
        }
      });
      expect((await x.discard(3)).status).toBe(200);
      expect(
        await f.sql`select status,git_ref,revision,draft_content_temp from chapters where id=${x.id}`
      ).toEqual([{ status, git_ref: ref, revision: 2, draft_content_temp: null }]);
      expect(await x.counts()).toEqual(noSideEffects);
    }
  );
  it.each(["changed", "unknown"])(
    "旧依据 %s 不因重开更新，按草稿、章节、文件、原依据依次冲突",
    async (reason) => {
      const x = await blank();
      expect((await x.patch(1, originalText)).status).toBe(200);
      await f.sql`update chapters set status='REVIEWING',git_ref=${ref},revision=2,draft_base_chapter_revision=${reason === "changed" ? 1 : null} where id=${x.id}`;
      await markLegacyReview(x);
      const before = await x.view();
      expect(before.status).toBe(200);
      for (const [d, c, r, code] of [
        [1, 1, null, "draft_revision_conflict"],
        [2, 1, null, "revision_conflict"],
        [2, 2, null, "git_ref_conflict"],
        [2, 2, ref, "draft_base_conflict"]
      ] as const) {
        expect(await x.patch(d, "迟到", { chapter_revision: c, base_git_ref: r })).toMatchObject({
          status: 409,
          body: { error_code: "chapter." + code }
        });
      }
      expect((await x.view()).body).toMatchObject({
        data: {
          draft: {
            draft_content_temp: originalText,
            draft_revision: 2,
            draft_base_chapter_revision: reason === "changed" ? 1 : null
          }
        }
      });
      const options = { chapter_revision: 2, base_git_ref: ref, adopt_current_base: true };
      expect((await x.patch(1, "旧确认", options)).status).toBe(409);
      expect((await x.patch(2, "明确采用", options)).status).toBe(200);
      await f.sql`update chapters set revision=3 where id=${x.id}`;
      expect(await x.patch(3, "未确认", { chapter_revision: 3, base_git_ref: ref })).toMatchObject({
        status: 409,
        body: { error_code: "chapter.draft_base_conflict" }
      });
      expect((await x.get()).body).toMatchObject({
        data: { draft_revision: 3, draft_content_temp: "明确采用", draft_base_chapter_revision: 2 }
      });
      expect(await x.counts()).toEqual(noSideEffects);
    }
  );
});

describe("旧式直写与工作稿隔离", () => {
  it.each(["streaming", "done", "缺证", "已准备", "异任务", "活跃后失败", "已终结"] as const)(
    "DRAFTING %s",
    async (mode) => {
      const x = await blank();
      const sub = mode === "streaming" || mode === "done" ? mode : "paused";
      await f.sql`update chapters set status='DRAFTING',draft_substate=${sub},revision=3 where id=${x.id}`;
      if (sub === "paused" && mode !== "缺证") {
        const task_id = uuid();
        await f.tx(x.w, async (tx) => {
          const append = (kind: string, payload: unknown) =>
            tx.eventStore.append({
              kind,
              tenantId: x.w.tenantId,
              projectId: x.w.project,
              actorId: x.w.userId,
              actorType: "writer",
              entityRef: { kind: "chapter", id: x.id },
              payload
            });
          const basis = {
            task_id,
            base_git_ref: null,
            rule_id: uuid(),
            rule_revision: 1,
            request_chapter_revision: 1
          };
          await append("chapter.status_changed", {
            ...basis,
            from_status: "BACKLOG",
            from_draft_substate: null,
            to_status: "DRAFTING",
            to_draft_substate: "streaming",
            before_revision: 1,
            after_revision: 2
          });
          if (mode === "已准备") await append("writer.output_prepared", { task_id, chapter_id: x.id });
          await append("chapter.status_changed", {
            ...basis,
            from_status: "DRAFTING",
            from_draft_substate: "streaming",
            to_status: "DRAFTING",
            to_draft_substate: "paused",
            before_revision: 2,
            after_revision: 3,
            reason: "llm.cancelled"
          });
          await append("agent.task_failed", {
            task_id: mode === "异任务" ? uuid() : task_id,
            error_code: "llm.cancelled",
            completion_status: "failed",
            retryable: true,
            duration_ms: 400
          });
          if (mode === "活跃后失败")
            await append("chapter.status_changed", {
              ...basis,
              task_id: uuid(),
              to_status: "DRAFTING",
              to_draft_substate: "streaming",
              after_revision: 4
            });
        });
      }
      const counts = await x.counts();
      expect(await x.eligibility()).toMatchObject({
        status: 200,
        body: { data: { chapter_id: x.id, chapter_revision: 3, draft_editable: mode === "已终结" } }
      });
      expect(await x.counts()).toEqual(counts);
      const res = await x.patch(1, originalText, { chapter_revision: 3 });
      if (mode === "已终结") {
        expect(res.status).toBe(200);
        expect((await x.discard(2)).status).toBe(200);
      } else {
        expect(res).toMatchObject({ status: 422, body: { error_code: "chapter.edit_not_allowed" } });
        expect((await x.discard(1)).status).toBe(422);
        expect((await x.get()).body).toMatchObject({ data: { draft_revision: 1, ...noDraft } });
      }
    }
  );
  it("旧版文件在册，即使当前引用丢失也不能冒充首次起稿", async () => {
    const x = await blank();
    await f.sql`insert into chapter_versions(id,tenant_id,project_id,chapter_id,git_ref,source,created_by_user_id) values(${uuid()},${x.w.tenantId},${x.w.project},${x.id},${ref},'author',${x.w.userId})`;
    expect(await x.eligibility()).toMatchObject({ status: 200, body: { data: { draft_editable: false } } });
    expect((await x.patch(1, "")).status).toBe(422);
  });
});
