/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：把浏览器中的章节与 PostgreSQL 事件、幂等记录、模型用量和 Git 正文交叉核验。
 */

import assert from "node:assert/strict";
import { isDeepStrictEqual } from "node:util";
import type { Page, Request } from "playwright-core";
import type postgres from "postgres";
import { z } from "zod";
import { FrozenReviewBasisV1Schema, type ChapterResource } from "@narrative-maestro/shared";
import { LocalDraftSchema } from "../../apps/web/src/features/editor/draft-record.ts";
import type { createGiteaClient } from "../../packages/core/src/adapters/gitea/client.ts";
import type { ChapterFixture } from "./chapter-fixture.ts";

type Git = ReturnType<typeof createGiteaClient>;
export interface ChapterEvidence {
  revision: number;
  draft: number;
  status: string;
  versions: number;
  commits: number;
  requests: number;
  reports: number;
  tasks: number;
  usage: number;
  decisions: number;
  published: number;
  resubmitted: number;
}

const EventRow = z.object({
  id: z.uuid(),
  kind: z.string(),
  cause: z.uuid().nullable(),
  ref: z.string().nullable(),
  payload: z.record(z.string(), z.unknown())
});
type EventRow = z.infer<typeof EventRow>;

function unique(events: readonly EventRow[], kind: string, cause?: string): EventRow {
  const rows = events.filter((e) => e.kind === kind && (cause === undefined || e.cause === cause));
  const [event] = rows;
  assert.ok(event && rows.length === 1, "应当只有一个匹配的 " + kind);
  return event;
}

export async function readLocalCopy(page: Page, id: string): Promise<string | null> {
  return page.evaluate((chapter) => {
    const names = Object.keys(localStorage).filter(
      (key) => key.startsWith("nm:drafts:v2:") && key.endsWith(":" + chapter)
    );
    if (!names.length) return null;
    if (names.length !== 1 || !names[0]) throw new Error("应有且仅有本章副本");
    return localStorage.getItem(names[0]);
  }, id);
}

// 决定前后逐项检查服务端原始记录。本地两槽按原始字符串比较，不把工作稿或会话写入证据文件。
export async function checkPreservation(
  sql: postgres.Sql,
  page: Page,
  fixture: ChapterFixture
): Promise<() => Promise<void>> {
  const id = fixture.chapter.id;
  const readLocal = () => readLocalCopy(page, id);
  const readStored = async () => {
    const [row] = await sql`SELECT draft_content_temp,draft_session_id,draft_updated_at::text AS saved,
      draft_revision,draft_base_chapter_revision,draft_base_git_ref FROM chapters WHERE id=${id}`;
    assert.ok(row);
    return row;
  };
  const raw = await readLocal();
  assert.ok(raw);
  const { working, backup } = LocalDraftSchema.parse(JSON.parse(raw));
  const row = await readStored();
  assert.ok(working?.sync_status === "synced_to_l2" && backup);
  assert.ok(working.content === row["draft_content_temp"] && working.content !== backup.content);
  assert.equal(working.draft_revision, row["draft_revision"]);
  assert.equal(working.chapter_revision, row["draft_base_chapter_revision"]);
  assert.equal(working.base_git_ref, row["draft_base_git_ref"]);
  assert.ok(working.draft_session_id === row["draft_session_id"], "草稿会话不一致");
  assert.ok(row["saved"]);
  return async () => {
    assert.ok(raw === (await readLocal()), "决定改变了本地工作副本或发布备份");
    assert.ok(isDeepStrictEqual(row, await readStored()), "决定改变了服务端草稿或其原始依据");
  };
}

// 把浏览器首发与对应事件、持久化结果逐笔关联。草稿 PATCH 不使用业务键。
export async function verifyCommands(
  sql: postgres.Sql,
  project: string,
  writes: readonly Request[]
): Promise<void> {
  const events = await sql`SELECT kind,trace_id,payload->>'idempotency_key' AS key FROM event_store
    WHERE project_id=${project}
    AND kind IN ('chapter.generated','chapter.published','chapter.review_resubmitted','review.user_decided')
    ORDER BY stream_revision`;
  const posts = writes.filter((r) => r.method() === "POST");
  assert.equal(events.length, posts.length);
  for (const [index, request] of posts.entries()) {
    const event = events[index];
    const headers = request.headers();
    const key = headers["idempotency-key"];
    assert.ok(event && key && event["trace_id"] === headers["x-trace-id"], "命令和事件必须来自同一次请求");
    if (request.url().endsWith("/publish")) assert.ok(event["key"] === key);
    const result = await sql`SELECT operation_type,status FROM idempotency_keys WHERE idempotency_key=${key}`;
    assert.equal(result.length, 1);
    assert.equal(result[0]?.["operation_type"], key.split(":")[0]);
    assert.equal(result[0]?.["status"], "succeeded");
  }
}

// 每个场景在独立项目中只建一章。不能将 Director 前置会话的任务和用量计入本章。
export async function verifyChapter(
  sql: postgres.Sql,
  git: Git,
  fixture: ChapterFixture,
  current: ChapterResource,
  rounds: readonly ChapterResource[]
): Promise<ChapterEvidence> {
  const { chapter, rule } = fixture;
  const first = rounds[0];
  assert.ok(first?.git_ref && current.git_ref);
  const changed = first.git_ref !== current.git_ref;
  const approved = current.status === "APPROVED";
  assert.equal(current.id, chapter.id);
  assert.equal(current.status, approved ? "APPROVED" : "USER_REVIEW");
  const registered = await sql<{ git_ref: string; source: string }[]>`
    SELECT git_ref, source FROM chapter_versions WHERE chapter_id=${chapter.id} ORDER BY created_at DESC`;
  const repo = "repos/" + chapter.project_id;
  const path = "chapters/v01/ch001.md";
  const history = await git.listCommits(repo, path, { ref: "main", limit: 10 });
  const refs = changed ? [current.git_ref, first.git_ref] : [first.git_ref];
  assert.deepEqual(
    registered.map((r) => r.source),
    changed ? ["author", "writer"] : ["writer"]
  );
  assert.deepEqual(
    registered.map((r) => r.git_ref),
    refs
  );
  assert.deepEqual(
    history.map((item) => item.sha),
    refs
  );
  const file = await git.getFile(repo, path, "main");
  assert.ok(
    file?.lastCommitSha === current.git_ref && file.content === current.content_markdown,
    "Git 正文或当前 SHA 与详情不符"
  );

  const events = z.array(EventRow).parse(
    await sql`
    SELECT event_id AS id,kind,cause_event_id AS cause,git_ref AS ref,payload
    FROM event_store WHERE project_id=${chapter.project_id} AND actor_type IS DISTINCT FROM 'director'
    ORDER BY stream_revision`
  );
  const of = (kind: string) => events.filter((e) => e.kind === kind);
  const generated = unique(events, "chapter.generated");
  const requests = of("review.auto_requested");
  const published = of("chapter.published");
  const resubmitted = of("chapter.review_resubmitted");
  assert.equal(published.length, Number(changed));
  assert.equal(resubmitted.length, rounds.length - 1);
  assert.equal(requests.length, rounds.length);
  assert.equal(of("review.report_created").length, rounds.length);
  assert.equal(of("review.auto_failed").length, 0);
  assert.equal(of("agent.task_started").length, rounds.length);
  assert.equal(of("agent.task_completed").length, rounds.length);
  assert.deepEqual(
    of("chapter.status_changed").map((e) => e.payload["to_status"]),
    [
      "DRAFTING",
      "DRAFTING",
      "REVIEWING",
      "USER_REVIEW",
      ...(rounds.length === 2 ? ["REVIEWING", "USER_REVIEW"] : []),
      ...(approved ? ["APPROVED"] : [])
    ]
  );
  const reports = await sql<
    { id: string; reviewed_git_ref: string; reviewed_rule_id: string; reviewed_rule_revision: number }[]
  >`
    SELECT id,reviewed_git_ref,reviewed_rule_id,reviewed_rule_revision FROM review_reports
    WHERE chapter_id=${chapter.id} ORDER BY reviewed_chapter_revision`;
  assert.equal(reports.length, rounds.length);
  const tasks = new Map([[z.uuid().parse(generated.payload["task_id"]), "writer_chapter_draft"]]);
  for (const [index, reviewed] of rounds.entries()) {
    const report = reports[index];
    const request = requests[index];
    const cause = index === 0 ? generated : unique(events, "chapter.review_resubmitted");
    assert.ok(report && request && reviewed.latest_review);
    assert.equal(report.id, reviewed.latest_review.id);
    assert.equal(report.reviewed_git_ref, reviewed.git_ref);
    assert.equal(report.reviewed_rule_id, rule.id);
    assert.equal(report.reviewed_rule_revision, rule.revision);
    const basis = FrozenReviewBasisV1Schema.parse(request.payload["review_basis"]);
    assert.equal(basis.rule_id, rule.id);
    assert.equal(basis.rule_revision, rule.revision);
    assert.deepEqual(basis.author_intent_ids, reviewed.latest_review.reviewed_author_intent_ids);
    assert.equal(request.payload["chapter_revision"], reviewed.latest_review.reviewed_chapter_revision);
    assert.equal(request.ref, reviewed.git_ref);
    assert.equal(request.cause, cause.id);
    assert.equal(request.payload["source"], index === 0 ? "writer_generated" : "author_publish");
    const done = unique(events, "review.report_created", request.id);
    assert.equal(done.payload["report_id"], report.id);
    const task = z.uuid().parse(done.payload["task_id"]);
    assert.equal(unique(events, "agent.task_started", request.id).payload["task_id"], task);
    assert.equal(of("agent.task_completed").filter((e) => e.payload["task_id"] === task).length, 1);
    tasks.set(task, "chapter_review");
    const key = await sql`SELECT 1 FROM idempotency_keys WHERE operation_type='chapter.review'
      AND idempotency_key=${"chapter.review:" + request.id} AND status='succeeded' AND resource_id=${report.id}`;
    assert.equal(key.length, 1);
  }
  const usage = await sql<{ task_id: string; task_kind: string; provider: string; status: string }[]>`
    SELECT task_id,task_kind,provider,status FROM llm_usage_events WHERE chapter_id=${chapter.id}`;
  assert.equal(tasks.size, 1 + rounds.length);
  assert.equal(usage.length, tasks.size);
  assert.equal(new Set(usage.map((u) => u.task_id)).size, tasks.size);
  for (const row of usage) {
    assert.equal(row.provider, "mock_writer");
    assert.equal(row.status, "succeeded");
    assert.equal(row.task_kind, tasks.get(row.task_id));
  }
  const decisions = of("review.user_decided");
  assert.equal(decisions.length, Number(approved));
  assert.equal(of("chapter.approved").length, Number(approved));
  if (approved) {
    const decision = unique(events, "review.user_decided");
    assert.equal(decision.payload["review_report_id"], rounds.at(-1)?.latest_review?.id);
    assert.equal(decision.payload["decision"], "APPROVED");
    assert.equal(decision.payload["before_chapter_revision"], current.revision - 1);
    assert.equal(decision.payload["after_chapter_revision"], current.revision);
    assert.equal(decision.ref, current.git_ref);
    assert.equal(unique(events, "chapter.approved", decision.id).ref, current.git_ref);
    assert.equal(unique(events, "chapter.status_changed", decision.id).payload["to_status"], "APPROVED");
  }
  const [stored] = await sql`
    SELECT status,revision,draft_revision,git_ref,
       (draft_content_temp IS NULL AND draft_session_id IS NULL AND draft_updated_at IS NULL AND
        draft_base_chapter_revision IS NULL AND draft_base_git_ref IS NULL) AS cleared
    FROM chapters WHERE id=${chapter.id}`;
  assert.ok(stored);
  assert.deepEqual(
    { ...stored },
    {
      cleared: !current.has_unpublished_draft,
      status: current.status,
      revision: current.revision,
      draft_revision: current.draft_revision,
      git_ref: current.git_ref
    }
  );
  return {
    revision: current.revision,
    draft: current.draft_revision,
    status: current.status,
    versions: registered.length,
    commits: history.length,
    requests: requests.length,
    reports: reports.length,
    tasks: tasks.size,
    usage: usage.length,
    decisions: decisions.length,
    published: published.length,
    resubmitted: resubmitted.length
  };
}
