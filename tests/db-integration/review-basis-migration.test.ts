/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：在 PostgreSQL 验证审核基线的历史请求防线与幂等快照容量约束。
 */
import { readFileSync } from "node:fs";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { createDbClient, loadDbPoolConfigFromEnv } from "@narrative-maestro/core";
import type { DbClient } from "@narrative-maestro/core";
import { createUuidV7 } from "@narrative-maestro/shared";

import { checkReviewUpgrade } from "../../packages/core/migrations/review-upgrade-preflight.ts";
import { computeRequestHash } from "../../packages/core/src/services/request-hash.ts";
let client: DbClient;
const migration = readFileSync("packages/core/migrations/0014_review_report_basis.sql", "utf8");
const guardEnd = migration.indexOf("\n$$;");
if (guardEnd < 0) throw new Error("审核基线迁移缺少 REVIEWING guard");
const guard = migration.slice(0, guardEnd + "\n$$;".length);

beforeAll(async () => {
  client = await createDbClient(loadDbPoolConfigFromEnv(process.env));
});
afterAll(async () => {
  await client.close();
});

async function runGuard(
  mode:
    | "valid"
    | "missing"
    | "missing_invalid_revision"
    | "invalid_basis"
    | "later_invalid"
    | "empty_origin"
    | "wrong_entity"
    | "invalid_intent"
    | "legacy_rule"
    | "generated"
    | "reverted"
    | "resubmitted"
    | "archived"
    | "report"
    | "failed"
    | "orphan_failed"
    | "mismatched_failed"
    | "missing_failure_event"
    | "running"
    | "retrying"
    | "bad_hash",
  ruleId = createUuidV7()
): Promise<void> {
  const tenantId = createUuidV7();
  const projectId = createUuidV7();
  const chapterId = createUuidV7();
  const userId = createUuidV7();
  const causeId = createUuidV7();
  const requestId = createUuidV7();
  await client.system.begin(async (sql) => {
    // 临时表只遮蔽此事务中的生产表，执行的 guard 本身直接取自真实 migration。
    await sql`create temporary table chapters (
      id uuid, tenant_id uuid, project_id uuid, status text, deleted_at timestamptz, revision integer, git_ref text
    ) on commit drop`;
    await sql`create temporary table projects (id uuid,tenant_id uuid,deleted_at timestamptz) on commit drop`;
    await sql`create temporary table rules (id uuid,hook_design jsonb) on commit drop`;
    await sql`insert into projects values (${projectId},${tenantId},null)`;
    if (mode === "archived") await sql`update projects set deleted_at=now()`;
    await sql`create temporary table idempotency_keys (
      tenant_id uuid, user_id uuid, operation_type text, idempotency_key text, status text, request_hash text,
      operation_context jsonb, response_status int, response_body jsonb, error_code text
    ) on commit drop`;
    await sql`insert into rules values (${ruleId},${JSON.stringify(mode === "legacy_rule" ? { author_intents: ["cue"] } : { author_intents: [{ id: ruleId, kind: "suspense", summary: "  原文  " }] })}::text::jsonb)`;
    await sql`create temporary table tenant_members (tenant_id uuid, user_id uuid) on commit drop`;
    await sql`create temporary table event_store (
      event_id uuid, tenant_id uuid, project_id uuid, stream_id text, stream_revision integer,
      kind text, kind_version integer, actor_type text, actor_id uuid, entity_ref jsonb,
      payload jsonb, cause_event_id uuid, git_ref text
    ) on commit drop`;
    await sql`insert into chapters values (${chapterId}, ${tenantId}, ${projectId}, 'REVIEWING', null,
      ${mode === "missing_invalid_revision" ? 0 : 3}, 'abcdef123')`;
    await sql`insert into tenant_members values (${tenantId}, ${userId})`;
    if (mode !== "missing" && mode !== "missing_invalid_revision") {
      const stream = `chapter:${chapterId}`;
      const entity = JSON.stringify({ kind: "chapter", id: chapterId });
      const source =
        mode === "generated" ? "writer_generated" : mode === "reverted" ? "chapter_revert" : "author_publish";
      const kind =
        mode === "generated"
          ? "chapter.generated"
          : mode === "reverted"
            ? "chapter.reverted"
            : mode === "resubmitted"
              ? "chapter.review_resubmitted"
              : "chapter.published";
      const base = { git_ref: "abcdef123", content_hash: "a".repeat(64), change_size: null };
      const key = (mode === "reverted" ? "chapter.revert:" : "chapter.publish:") + createUuidV7();
      const origin =
        mode === "empty_origin"
          ? {}
          : mode === "generated"
            ? { ...base, rule_id: ruleId, rule_revision: 1, task_id: createUuidV7(), base_git_ref: null }
            : mode === "resubmitted"
              ? { source, chapter_id: chapterId, idempotency_key: key, git_ref: base.git_ref }
              : {
                  ...base,
                  idempotency_key: key,
                  commit_message: "test",
                  ...(mode === "reverted" ? { target_sha: "abcdef123", from_git_ref: null } : {})
                };
      const request = {
        chapter_id: chapterId,
        chapter_revision: 3,
        git_ref: "abcdef123",
        round: "textual",
        source,
        requested_by_user_id: userId,
        review_basis:
          mode === "invalid_basis"
            ? {}
            : {
                v: 1,
                rule_id: ruleId,
                rule_revision: 1,
                detailed_outline: "冻结细纲",
                writing_constraints: {},
                hook_design:
                  mode === "invalid_intent"
                    ? { author_intents: [{ id: ruleId, kind: "wrong", summary: "x" }] }
                    : {},
                author_intent_ids: mode === "invalid_intent" ? [ruleId] : []
              }
      };
      const payload = JSON.stringify(request);
      await sql`insert into event_store values (
        ${causeId}, ${tenantId}, ${projectId}, ${stream}, 1, ${kind}, 1,
        ${mode === "generated" ? "writer" : "user"}, ${userId}, ${mode === "wrong_entity" ? "{}" : entity}::text::jsonb, ${JSON.stringify(origin)}::text::jsonb, null, 'abcdef123'
      )`;
      await sql`insert into event_store values (
        ${requestId}, ${tenantId}, ${projectId}, ${stream}, 2, 'review.auto_requested', 1,
        'system', null, ${entity}::text::jsonb, ${payload}::text::jsonb, ${causeId}, 'abcdef123'
      )`;
      if (mode === "later_invalid") {
        await sql`insert into event_store values (
          ${createUuidV7()}, ${tenantId}, ${projectId}, ${stream}, 3, 'review.auto_requested', 1,
          'system', null, ${entity}::text::jsonb, '{}'::jsonb, ${causeId}, 'abcdef123'
        )`;
      }
      const taskId = createUuidV7();
      const reportId = createUuidV7();
      const failure = { error_code: "system.unknown", params: {} };
      if (["failed", "orphan_failed", "mismatched_failed", "report"].includes(mode)) {
        const report = mode === "report";
        const identity = { task_id: taskId, auto_review_request_id: requestId, chapter_id: chapterId };
        const fact = report
          ? {
              ...identity,
              report_id: reportId,
              reviewed_chapter_revision: 3,
              reviewed_git_ref: "abcdef123",
              reviewed_rule_id: ruleId,
              reviewed_rule_revision: 1,
              reviewed_author_intent_ids: [],
              round: "textual",
              textual_issue_count: 0,
              structural_issue_count: 0,
              blocking_issue_count: 0,
              conclusion: "pass"
            }
          : { ...identity, ...failure };
        await sql`insert into event_store values (${createUuidV7()}, ${tenantId}, ${projectId}, ${stream}, 3,
          ${report ? "review.report_created" : "review.auto_failed"}, ${report ? 3 : 1}, 'reviewer', ${userId},
          ${entity}::text::jsonb, ${JSON.stringify(fact)}::text::jsonb, ${requestId}, 'abcdef123')`;
      }
      if (
        ["failed", "mismatched_failed", "missing_failure_event", "running", "retrying", "bad_hash"].includes(
          mode
        )
      ) {
        const hash = computeRequestHash("chapter.review", {
          auto_review_request_id: requestId,
          chapter_revision: 3,
          git_ref: "abcdef123",
          round: "textual",
          review_basis: request.review_basis
        });
        const op = {
          v: 2,
          auto_review_request_id: requestId,
          chapter_id: chapterId,
          task_id: mode === "mismatched_failed" ? createUuidV7() : taskId,
          report_id: reportId
        };
        const status =
          mode === "running" || mode === "bad_hash"
            ? "processing"
            : mode === "retrying"
              ? "failed_retryable"
              : "failed_final";
        await sql`insert into idempotency_keys values (${tenantId}, ${userId}, 'chapter.review', ${"chapter.review:" + requestId}, ${status}, ${mode === "bad_hash" ? "other" : hash},
          ${JSON.stringify(op)}::text::jsonb, 500, ${JSON.stringify(failure)}::text::jsonb, 'system.unknown')`;
      }
    }
    await checkReviewUpgrade(sql);
    await sql.unsafe(guard);
    const [stored] =
      await sql`select hook_design #>> '{author_intents,0,summary}' AS summary from rules where id=${ruleId}`;
    expect(stored?.["summary"]).toBe("  原文  ");
  });
}

describe("0014 REVIEWING 迁移防线", () => {
  it("旧版合法的非结构化作者意图在升级前报告 Rule ID", async () => {
    const id = createUuidV7();
    await expect(runGuard("legacy_rule", id)).rejects.toThrow(`rule=${id}`);
  });
  it.each([
    "valid",
    "generated",
    "reverted",
    "resubmitted",
    "archived",
    "failed",
    "running",
    "retrying"
  ] as const)("%s 合法的最新冻结请求允许迁移", async (mode) => {
    await expect(runGuard(mode)).resolves.toBeUndefined();
  });
  it("旧版没有自动请求的在审章节允许预检，留待 0019 标记", async () => {
    await expect(runGuard("missing")).resolves.toBeUndefined();
  });
  it.each([
    "missing_invalid_revision",
    "invalid_basis",
    "later_invalid",
    "empty_origin",
    "wrong_entity",
    "invalid_intent",
    "report",
    "orphan_failed",
    "mismatched_failed",
    "missing_failure_event",
    "bad_hash"
  ] as const)("%s 不得把无效或较旧请求冒充最新合法基线", async (mode) => {
    await expect(runGuard(mode)).rejects.toThrow(/chapter=[a-f0-9-]{36}/);
  });
});

it("0016 按操作限制快照字节数，降级遇到大基线时完整保留记录", async () => {
  const path = "packages/core/migrations/0016_chapter_review_context_size";
  const up = readFileSync(`${path}.sql`, "utf8");
  const down = readFileSync(`${path}.down.sql`, "utf8");
  const limit = 3 * 1024 * 1024;
  const violation = { code: "23514", constraint_name: "idempotency_keys_operation_context_shape_check" };
  await client.system.begin(async (sql) => {
    await sql`CREATE TEMP TABLE idempotency_keys (operation_type text, operation_context jsonb) ON COMMIT DROP`;
    const insert = (operation: string, bytes: number) =>
      sql.savepoint(
        (sp) => sp`
        INSERT INTO idempotency_keys VALUES (${operation}, jsonb_build_object('review_basis',
          jsonb_build_object('pad', repeat('x', ${bytes} - octet_length('{"review_basis": {"pad": ""}}'::text)))))
      `
      );
    await sql.unsafe(down);
    await insert("project.create", 4096);
    await expect(insert("chapter.publish", 4097)).rejects.toMatchObject(violation);
    await sql.unsafe(up);
    await expect(insert("project.create", 4097)).rejects.toMatchObject(violation);
    await expect(
      sql.savepoint(
        (sp) => sp`
      INSERT INTO idempotency_keys VALUES ('chapter.revert', jsonb_build_object('review_basis', '{}'::jsonb, 'other', repeat('x', 4096)))
    `
      )
    ).rejects.toMatchObject(violation);
    await insert("chapter.publish", limit);
    await expect(insert("chapter.revert", limit + 1)).rejects.toMatchObject(violation);

    await expect(sql.savepoint((sp) => sp.unsafe(down))).rejects.toMatchObject(violation);
    const sizes = await sql<{ bytes: number }[]>`SELECT octet_length(operation_context::text) AS bytes
      FROM idempotency_keys ORDER BY bytes`;
    expect(sizes.map((row) => row.bytes)).toEqual([4096, limit]);
    // 只移除临时表中本测试的超限样本，验证剩余旧行可以 down / up。
    await sql`DELETE FROM idempotency_keys WHERE operation_type = 'chapter.publish'`;
    await sql.unsafe(down);
    await expect(insert("chapter.revert", 4097)).rejects.toMatchObject(violation);
    await sql.unsafe(up);
    await insert("chapter.revert", limit);
  });
});
