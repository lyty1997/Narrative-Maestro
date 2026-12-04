/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：使用真实 PostgreSQL 验证审核报告无损往返、RLS、JSON 反例与稳定分页。
 */

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import {
  buildSystemDb,
  buildTenantDb,
  createDbClient,
  createPgTransactions,
  loadDbPoolConfigFromEnv
} from "@narrative-maestro/core";
import type {
  DbClient,
  ProjectInsert,
  ReviewReportInsert,
  TenantContext,
  WithSystemTransaction,
  WithTenantTransaction
} from "@narrative-maestro/core";
import { createUuidV7 } from "@narrative-maestro/shared";

let client: DbClient;
let withTenantTransaction: WithTenantTransaction;
let withSystemTransaction: WithSystemTransaction;

beforeAll(async () => {
  client = await createDbClient(loadDbPoolConfigFromEnv(process.env));
  const transactions = createPgTransactions({ client, buildTenantDb, buildSystemDb });
  withTenantTransaction = transactions.withTenantTransaction;
  withSystemTransaction = transactions.withSystemTransaction;
});

afterAll(async () => {
  await client.close();
});

async function seedTenant(): Promise<TenantContext> {
  const userId = createUuidV7();
  const tenantId = createUuidV7();
  await client.system`insert into users (id, email) values (${userId}, ${`${userId}@review.test`})`;
  await withSystemTransaction(async (db) => {
    await db.tenants.insertTenantWithOwner({
      id: tenantId,
      name: `review-${tenantId.slice(0, 8)}`,
      ownerUserId: userId
    });
  });
  return { tenantId, userId };
}

function makeProjectInsert(tenantId: string, title: string): ProjectInsert {
  const id = createUuidV7();
  return {
    id,
    tenantId,
    title,
    templateId: "xuanhuan",
    guidanceLevel: "balanced",
    autoAdvance: false,
    monthlyCostLimitMicrounits: 30_000_000,
    gitRepoPath: `repos/${id}`
  };
}

async function seedChapter(
  ctx: TenantContext,
  title: string,
  chapterNumber = 1
): Promise<{ projectId: string; chapterId: string; ruleId: string }> {
  const project = makeProjectInsert(ctx.tenantId, title);
  const volumeId = createUuidV7();
  const chapterId = createUuidV7();
  const ruleId = createUuidV7();
  await withTenantTransaction(ctx, async (db) => {
    await db.projects.insertProject(project);
    await db.volumes.insertVolume({
      id: volumeId,
      tenantId: ctx.tenantId,
      projectId: project.id,
      volumeNumber: 1,
      title: "第一卷",
      goal: "",
      conflict: "",
      climax: "",
      hook: "",
      chapterRange: "[1,100001)",
      relatedPlotlines: [],
      metadata: {}
    });
    await db.chapters.insertChapter({
      id: chapterId,
      tenantId: ctx.tenantId,
      projectId: project.id,
      volumeId,
      chapterNumber,
      title: "开篇"
    });
    await db.rules.insertRule({
      id: ruleId,
      tenantId: ctx.tenantId,
      projectId: project.id,
      volumeId,
      chapterNumber,
      detailedOutline: "",
      writingConstraints: {},
      hookDesign: {}
    });
  });
  return { projectId: project.id, chapterId, ruleId };
}

function makeReport(
  ctx: TenantContext,
  owner: Readonly<{ projectId: string; chapterId: string; ruleId: string }>,
  id = createUuidV7()
): ReviewReportInsert {
  const issueId = createUuidV7();
  return {
    id,
    tenantId: ctx.tenantId,
    projectId: owner.projectId,
    chapterId: owner.chapterId,
    reviewedChapterRevision: 2,
    reviewedGitRef: "9fceb02",
    reviewedRuleId: owner.ruleId,
    reviewedRuleRevision: 1,
    reviewedAuthorIntentIds: [],
    conclusion: "proceed_with_issues",
    overallRecommendation: "local_revise",
    issues: [
      {
        issue_id: issueId,
        dimension: "character_behavior",
        severity: "important",
        layer: "textual",
        round: "textual",
        summary: "角色动机与已确认设定不一致。",
        evidence_refs: [
          {
            kind: "chapter_paragraph",
            chapter_id: owner.chapterId,
            paragraph_range: [2, 4]
          },
          { kind: "character", character_id: createUuidV7() }
        ],
        metrics: { behavior_consistency_score: 0.42 },
        baseline_ref: { kind: "character", id: createUuidV7() },
        reasoning_summary: "当前选择与已确认的角色风险偏好相反。",
        suggestion: "补充能触发该异常选择的文本证据。",
        blocks_next_chapter: false
      }
    ],
    crossChapterSignals: [
      {
        kind: "plotline_stagnation",
        metrics: { stagnation_span: 3 },
        refs: [createUuidV7()]
      }
    ]
  };
}

function pgConstraintName(error: unknown): string | undefined {
  if (typeof error !== "object" || error === null) return undefined;
  const candidate = error as { constraint_name?: unknown; cause?: unknown };
  if (typeof candidate.constraint_name === "string") return candidate.constraint_name;
  return pgConstraintName(candidate.cause);
}

function descendingIds(left: string, right: string): readonly string[] {
  return left > right ? [left, right] : [right, left];
}

describe("ReviewReportRepository 真 PG 往返与排序", () => {
  it("完整 internal report 无损读回，同时间戳历史仍按 id 稳定分页", async () => {
    const ctx = await seedTenant();
    const owner = await seedChapter(ctx, "无损往返");
    const firstId = createUuidV7();
    const secondId = createUuidV7();
    const firstInput = makeReport(ctx, owner, firstId);
    const secondInput = { ...makeReport(ctx, owner, secondId), conclusion: "must_revise" as const };

    const result = await withTenantTransaction(ctx, async (db) => {
      const first = await db.reviewReports.insertReport(firstInput);
      const second = await db.reviewReports.insertReport(secondInput);
      const byId = await db.reviewReports.findReportById(firstId);
      const latest = await db.reviewReports.findLatestByChapter(owner.projectId, owner.chapterId);
      const page1 = await db.reviewReports.listReportsByChapter(owner.projectId, owner.chapterId, {
        limit: 1
      });
      if (page1.nextCursor === null) throw new Error("两条报告的首页应有 nextCursor");
      const page2 = await db.reviewReports.listReportsByChapter(owner.projectId, owner.chapterId, {
        limit: 1,
        cursor: page1.nextCursor
      });
      return { first, second, byId, latest, page1, page2 };
    });

    expect(result.first.createdAt).toEqual(result.second.createdAt);
    expect(result.byId).toMatchObject({
      ...firstInput,
      crossChapterSignals: firstInput.crossChapterSignals
    });
    const expectedIds = descendingIds(firstId, secondId);
    expect(result.latest?.id).toBe(expectedIds[0]);
    expect(result.page1.items.map((report) => report.id)).toEqual([expectedIds[0]]);
    expect(result.page2.items.map((report) => report.id)).toEqual([expectedIds[1]]);
    expect(result.page2.nextCursor).toBeNull();
  });

  it("列表与 latest 查询命中规定复合索引", async () => {
    const ctx = await seedTenant();
    const owner = await seedChapter(ctx, "查询计划");
    await withTenantTransaction(ctx, (db) => db.reviewReports.insertReport(makeReport(ctx, owner)));

    // 用真 app_user + RLS session 执行与 Repository 相同的无 tenant_id 显式谓词查询：
    // 证明 planner 能从 policy 中取得 tenant 前缀，而不是 system_role 手写 tenant 条件才命中索引。
    const planRows = await client.app.begin(async (sql) => {
      await sql`
        select
          set_config('app.tenant_id', ${ctx.tenantId}, true),
          set_config('app.user_id', ${ctx.userId}, true)
      `;
      await sql`set local enable_seqscan = off`;
      return sql<{ "QUERY PLAN": unknown }[]>`
        explain (format json, costs off)
        select id
        from review_reports
        where project_id = ${owner.projectId}
          and chapter_id = ${owner.chapterId}
          and deleted_at is null
        order by created_at desc, id desc
        limit 1
      `;
    });
    expect(JSON.stringify(planRows[0]?.["QUERY PLAN"])).toContain(
      "review_reports_tenant_project_chapter_created_idx"
    );
  });
});

describe("ReviewReportRepository 租户/项目/章节隔离", () => {
  it("RLS 隔离跨租户读写，复合 FK 拒绝同租户串项目章节", async () => {
    const tenantA = await seedTenant();
    const tenantB = await seedTenant();
    const ownerA = await seedChapter(tenantA, "租户 A 项目");
    const ownerA2 = await seedChapter(tenantA, "租户 A 另一项目");
    const ownerB = await seedChapter(tenantB, "租户 B 项目");
    const report = makeReport(tenantA, ownerA);
    await withTenantTransaction(tenantA, (db) => db.reviewReports.insertReport(report));

    const invisible = await withTenantTransaction(tenantB, async (db) => ({
      byId: await db.reviewReports.findReportById(report.id),
      history: await db.reviewReports.listReportsByChapter(ownerA.projectId, ownerA.chapterId, {
        limit: 10
      })
    }));
    expect(invisible.byId).toBeNull();
    expect(invisible.history.items).toEqual([]);

    await expect(
      withTenantTransaction(tenantA, (db) => db.reviewReports.insertReport(makeReport(tenantB, ownerB)))
    ).rejects.toThrow();

    let ownershipError: unknown;
    try {
      await withTenantTransaction(tenantA, (db) =>
        db.reviewReports.insertReport(
          makeReport(tenantA, {
            projectId: ownerA.projectId,
            chapterId: ownerA2.chapterId,
            ruleId: ownerA.ruleId
          })
        )
      );
    } catch (error) {
      ownershipError = error;
    }
    expect(pgConstraintName(ownershipError)).toBe("review_reports_chapter_owner_fk");

    const wrongProjectRead = await withTenantTransaction(tenantA, (db) =>
      db.reviewReports.findLatestByChapter(ownerA2.projectId, ownerA.chapterId)
    );
    expect(wrongProjectRead).toBeNull();
  });
});

describe("review_reports 数据库级 schema 与不可变守护", () => {
  it("新报告缺基线、重复意图或跨项目 Rule 均被数据库拒绝，基线字段不可改写", async () => {
    const ctx = await seedTenant();
    const owner = await seedChapter(ctx, "基线 DB 守护");
    const other = await seedChapter(ctx, "另一项目基线");
    const report = makeReport(ctx, owner);
    await withTenantTransaction(ctx, (db) => db.reviewReports.insertReport(report));

    await expect(client.system`
      insert into review_reports (
        id, tenant_id, project_id, chapter_id, reviewed_chapter_revision, reviewed_git_ref,
        conclusion, overall_recommendation, issues, cross_chapter_signals
      ) values (
        ${createUuidV7()}, ${ctx.tenantId}, ${owner.projectId}, ${owner.chapterId}, 2, '9fceb02',
        'pass', 'continue', '[]'::jsonb, '[]'::jsonb
      )
    `).rejects.toThrow("new review reports require a complete rule basis");

    const repeated = createUuidV7();
    await expect(client.system`
      insert into review_reports (
        id, tenant_id, project_id, chapter_id, reviewed_chapter_revision, reviewed_git_ref,
        reviewed_rule_id, reviewed_rule_revision, reviewed_author_intent_ids,
        conclusion, overall_recommendation, issues, cross_chapter_signals
      ) values (
        ${createUuidV7()}, ${ctx.tenantId}, ${owner.projectId}, ${owner.chapterId}, 2, '9fceb02',
        ${owner.ruleId}, 1, ARRAY[${repeated}::uuid, ${repeated}::uuid],
        'pass', 'continue', '[]'::jsonb, '[]'::jsonb
      )
    `).rejects.toThrow();

    let wrongRule: unknown;
    try {
      await withTenantTransaction(ctx, (db) =>
        db.reviewReports.insertReport({ ...makeReport(ctx, owner), reviewedRuleId: other.ruleId })
      );
    } catch (error) {
      wrongRule = error;
    }
    expect(pgConstraintName(wrongRule)).toBe("review_reports_rule_owner_fk");
    await expect(
      client.system`update review_reports set reviewed_rule_revision = 2 where id = ${report.id}`
    ).rejects.toThrow("review_reports facts are immutable");
  });

  it("绕过 Repository 的非法 conclusion / evidence JSON 仍不能落库", async () => {
    const ctx = await seedTenant();
    const owner = await seedChapter(ctx, "DB schema 反例");
    const valid = makeReport(ctx, owner);
    const invalidConclusionId = createUuidV7();
    await expect(
      client.system`
        insert into review_reports (
          id, tenant_id, project_id, chapter_id, reviewed_chapter_revision, reviewed_git_ref,
          reviewed_rule_id, reviewed_rule_revision, reviewed_author_intent_ids,
          conclusion, overall_recommendation, issues, cross_chapter_signals
        ) values (
          ${invalidConclusionId}, ${ctx.tenantId}, ${owner.projectId}, ${owner.chapterId}, 2, '9fceb02',
          ${owner.ruleId}, 1, '{}'::uuid[],
          ${"approved"}::review_conclusion, 'continue', ${JSON.stringify(valid.issues)}::jsonb, '[]'::jsonb
        )
      `
    ).rejects.toThrow();

    const invalidEvidenceId = createUuidV7();
    const invalidIssues = [{ ...valid.issues[0], evidence_refs: [] }];
    let evidenceError: unknown;
    try {
      await client.system`
        insert into review_reports (
          id, tenant_id, project_id, chapter_id, reviewed_chapter_revision, reviewed_git_ref,
          reviewed_rule_id, reviewed_rule_revision, reviewed_author_intent_ids,
          conclusion, overall_recommendation, issues, cross_chapter_signals
        ) values (
          ${invalidEvidenceId}, ${ctx.tenantId}, ${owner.projectId}, ${owner.chapterId}, 2, '9fceb02',
          ${owner.ruleId}, 1, '{}'::uuid[],
          'pass', 'continue', ${JSON.stringify(invalidIssues)}::jsonb, '[]'::jsonb
        )
      `;
    } catch (error) {
      evidenceError = error;
    }
    expect(pgConstraintName(evidenceError)).toBe("review_reports_issues_schema_check");

    const persisted = await client.system<{ n: number }[]>`
      select count(*)::int as n
      from review_reports
      where id in (${invalidConclusionId}, ${invalidEvidenceId})
    `;
    expect(persisted[0]?.n).toBe(0);
  });

  it("system_role 不可改写或硬删除报告，但 deleted_at 软删除后 Repository 不再返回", async () => {
    const ctx = await seedTenant();
    const owner = await seedChapter(ctx, "不可变报告");
    const report = makeReport(ctx, owner);
    await withTenantTransaction(ctx, (db) => db.reviewReports.insertReport(report));

    await expect(
      client.system`
        update review_reports
        set conclusion = 'must_rollback'
        where id = ${report.id}
      `
    ).rejects.toThrow("review_reports facts are immutable");

    await expect(client.system`delete from review_reports where id = ${report.id}`).rejects.toThrow(
      "review_reports facts are immutable"
    );
    await expect(
      withTenantTransaction(ctx, (db) => db.reviewReports.findReportById(report.id))
    ).resolves.toMatchObject({ id: report.id, deletedAt: null });

    await client.system`update review_reports set deleted_at = now() where id = ${report.id}`;
    const hidden = await withTenantTransaction(ctx, (db) => db.reviewReports.findReportById(report.id));
    expect(hidden).toBeNull();
  });
});
