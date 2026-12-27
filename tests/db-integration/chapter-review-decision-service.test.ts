/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：使用真实 PostgreSQL 验证用户审核决策的行锁、幂等、报告身份与原子事件链。
 */

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { observe } from "./cli-lock-wait.ts";

import {
  buildSystemDb,
  buildTenantDb,
  createChapterService,
  createContentSafetyService,
  createDbClient,
  createIdempotentUnitOfWork,
  createPgTransactions,
  loadDbPoolConfigFromEnv
} from "@narrative-maestro/core";
import type {
  ChapterRecord,
  ChapterService,
  CommandContext,
  CreateChapterReviewDecisionCommand,
  DbClient,
  EventStoreRecord,
  GitContentStore,
  GitHistoryReader,
  ReviewReportRepository,
  ReviewReportRecord,
  TenantContext,
  TenantDb,
  WithSystemTransaction,
  WithTenantTransaction
} from "@narrative-maestro/core";
import { createUuidV7 } from "@narrative-maestro/shared";
import type {
  ChapterStatus,
  DraftSubstate,
  InternalReviewConclusion,
  ReviewDecision
} from "@narrative-maestro/shared";

import {
  chapterDetailToResource,
  draftDiscardToResponse,
  toChapterConflictCurrent
} from "../../apps/api/src/lib/wire/chapter-mapper.ts";

const GIT_REF = "abcdef1234567890abcdef1234567890abcdef12";
const OTHER_GIT_REF = "1234567890abcdef1234567890abcdef12345678";

interface DecisionSeed {
  readonly ctx: TenantContext;
  readonly projectId: string;
  readonly volumeId: string;
  readonly chapterId: string;
  readonly ruleId: string;
  readonly chapterRevision: number;
  readonly report: ReviewReportRecord;
}

interface DecisionSeedOptions {
  readonly ctx?: TenantContext;
  readonly status?: ChapterStatus;
  readonly draftSubstate?: DraftSubstate;
  readonly chapterRevision?: number;
  readonly gitRef?: string;
  readonly conclusion?: InternalReviewConclusion;
}

let client: DbClient;
let withTenantTransaction: WithTenantTransaction;
let withSystemTransaction: WithSystemTransaction;
let service: ChapterService;

interface DeferredSignal {
  readonly promise: Promise<void>;
  resolve(): void;
}

function createDeferredSignal(): DeferredSignal {
  let resolvePromise: (() => void) | null = null;
  const promise = new Promise<void>((resolve) => {
    resolvePromise = resolve;
  });
  return {
    promise,
    resolve() {
      if (resolvePromise === null) throw new Error("deferred signal 未初始化");
      resolvePromise();
    }
  };
}

async function waitForSystemQueryLock(marker: string): Promise<void> {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const rows = await client.system<{ blocked: number }[]>`
      select count(*)::int as blocked
      from pg_stat_activity
      where usename = current_user
        and query like ${`%${marker}%`}
        and wait_event_type = 'Lock'
    `;
    if ((rows[0]?.blocked ?? 0) > 0) return;
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 5);
    });
  }
  throw new Error(`未观察到系统查询等待行锁：${marker}`);
}

const unusedGit: GitContentStore & GitHistoryReader = {
  getFile: () => Promise.reject(new Error("审核决策不应读取 Gitea")),
  commitFile: () => Promise.reject(new Error("审核决策不应写 Gitea")),
  listCommits: () => Promise.reject(new Error("审核决策不应读取 Gitea 历史"))
};

function createDecisionService(transaction: WithTenantTransaction = withTenantTransaction): ChapterService {
  const { withIdempotentUnitOfWork } = createIdempotentUnitOfWork({
    withTenantTransaction: transaction
  });
  return createChapterService({
    withTenantTransaction: transaction,
    withIdempotentUnitOfWork,
    gitContentStore: unusedGit,
    gitHistoryReader: unusedGit,
    contentSafetyService: createContentSafetyService([
      { term: "__review_decision_test_only__", severity: "critical", category: "test" }
    ]),
    toChapterSnapshot: (chapter): unknown => ({ id: chapter.id }),
    toDraftDiscardSnapshot: draftDiscardToResponse,
    toChapterReviewDecisionSnapshot: chapterDetailToResource,
    toChapterVersionSnapshot: (result): unknown => ({ sha: result.version.gitRef }),
    toChapterConflictCurrent,
    toRuleConflictCurrent: (rule): unknown => ({ id: rule.id, revision: rule.revision })
  });
}

beforeAll(async () => {
  client = await createDbClient(loadDbPoolConfigFromEnv(process.env));
  const transactions = createPgTransactions({ client, buildTenantDb, buildSystemDb });
  withTenantTransaction = transactions.withTenantTransaction;
  withSystemTransaction = transactions.withSystemTransaction;
  service = createDecisionService();
});

afterAll(async () => {
  await client.close();
});

async function seedTenant(): Promise<TenantContext> {
  const userId = createUuidV7();
  const tenantId = createUuidV7();
  await client.system`insert into users (id, email) values (${userId}, ${`${userId}@review-decision.test`})`;
  await withSystemTransaction((system) =>
    system.tenants.insertTenantWithOwner({
      id: tenantId,
      name: `review-decision-${tenantId.slice(0, 8)}`,
      ownerUserId: userId
    })
  );
  return { tenantId, userId, userName: "Decision Tester" };
}

function recommendationFor(conclusion: InternalReviewConclusion) {
  switch (conclusion) {
    case "pass":
      return "continue" as const;
    case "proceed_with_issues":
    case "must_revise":
      return "local_revise" as const;
    case "must_rollback":
      return "rollback_outline" as const;
  }
}

async function insertReport(
  seed: Omit<DecisionSeed, "report">,
  options: {
    readonly id?: string;
    readonly reviewedGitRef?: string;
    readonly conclusion?: InternalReviewConclusion;
  } = {}
): Promise<ReviewReportRecord> {
  const conclusion = options.conclusion ?? "must_rollback";
  return withTenantTransaction(seed.ctx, (db) =>
    db.reviewReports.insertReport({
      id: options.id ?? createUuidV7(),
      tenantId: seed.ctx.tenantId,
      projectId: seed.projectId,
      chapterId: seed.chapterId,
      reviewedChapterRevision: seed.chapterRevision - 1,
      reviewedGitRef: options.reviewedGitRef ?? GIT_REF,
      reviewedRuleId: seed.ruleId,
      reviewedRuleRevision: 1,
      reviewedAuthorIntentIds: [],
      conclusion,
      overallRecommendation: recommendationFor(conclusion),
      issues: [],
      crossChapterSignals: []
    })
  );
}

async function seedDecision(options: Readonly<DecisionSeedOptions> = {}): Promise<DecisionSeed> {
  const ctx = options.ctx ?? (await seedTenant());
  const projectId = createUuidV7();
  const volumeId = createUuidV7();
  const chapterId = createUuidV7();
  const ruleId = createUuidV7();
  const chapterRevision = options.chapterRevision ?? 8;
  const gitRef = options.gitRef ?? GIT_REF;

  await withTenantTransaction(ctx, async (db) => {
    await db.projects.insertProject({
      id: projectId,
      tenantId: ctx.tenantId,
      title: `decision-project-${projectId}`,
      templateId: "xuanhuan",
      guidanceLevel: "balanced",
      autoAdvance: false,
      monthlyCostLimitMicrounits: 30_000_000,
      gitRepoPath: `repos/${projectId}`
    });
    await db.volumes.insertVolume({
      id: volumeId,
      tenantId: ctx.tenantId,
      projectId,
      volumeNumber: 1,
      title: "第一卷",
      goal: "确认本轮正文",
      conflict: "报告建议与用户判断可能不同",
      climax: "用户作出最终选择",
      hook: "进入下一处理路径",
      chapterRange: "[1,100001)",
      relatedPlotlines: [],
      metadata: {}
    });
    await db.chapters.insertChapter({
      id: chapterId,
      tenantId: ctx.tenantId,
      projectId,
      volumeId,
      chapterNumber: 1,
      title: "待用户审核章节"
    });
    await db.rules.insertRule({
      id: ruleId,
      tenantId: ctx.tenantId,
      projectId,
      volumeId,
      chapterNumber: 1,
      detailedOutline: "",
      writingConstraints: {},
      hookDesign: {}
    });
  });
  await client.system`
    update chapters
    set status = ${options.status ?? "USER_REVIEW"},
        draft_substate = ${options.draftSubstate === undefined ? "done" : options.draftSubstate},
        git_ref = ${gitRef},
        revision = ${chapterRevision},
        updated_at = now()
    where id = ${chapterId}
  `;

  const base = { ctx, projectId, volumeId, chapterId, chapterRevision, ruleId };
  const report = await insertReport(base, {
    reviewedGitRef: gitRef,
    conclusion: options.conclusion ?? "must_rollback"
  });
  return { ...base, report };
}

function requestContext() {
  return { requestId: createUuidV7(), traceId: createUuidV7(), startedAt: new Date() };
}

function commandContext(id = createUuidV7()): CommandContext {
  return {
    operationType: "chapter.review.decision.create",
    idempotencyKey: `chapter.review.decision.create:${id}`
  };
}

function decisionCommand(
  seed: Readonly<DecisionSeed>,
  decision: ReviewDecision,
  overrides: Readonly<Partial<CreateChapterReviewDecisionCommand>> = {}
): CreateChapterReviewDecisionCommand {
  return {
    chapterId: seed.chapterId,
    chapterRevision: seed.chapterRevision,
    reviewReportId: seed.report.id,
    decision,
    reason: "用户已核对本轮报告",
    ...overrides
  };
}

async function readEvidence(seed: Readonly<DecisionSeed>): Promise<{
  readonly chapter: ChapterRecord | null;
  readonly report: ReviewReportRecord | null;
  readonly events: readonly EventStoreRecord[];
}> {
  return withTenantTransaction(seed.ctx, async (db) => ({
    chapter: await db.chapters.findChapterById(seed.chapterId),
    report: await db.reviewReports.findReportById(seed.report.id),
    events: (
      await db.eventStore.list({ entityRef: { kind: "chapter", id: seed.chapterId }, limit: 20 })
    ).toSorted((left, right) => left.streamRevision - right.streamRevision)
  }));
}

async function readIdempotency(ctx: TenantContext, key: string) {
  const rows = await client.system<
    { status: string; response_status: number | null; response_body: unknown; error_code: string | null }[]
  >`
    select status, response_status, response_body, error_code
    from idempotency_keys
    where tenant_id = ${ctx.tenantId}
      and user_id = ${ctx.userId}
      and operation_type = 'chapter.review.decision.create'
      and idempotency_key = ${key}
  `;
  return rows[0] ?? null;
}

describe("ChapterService 用户审核决策真 PG 纵切", () => {
  it("确认安排持有作品锁时，审核决定等待作品且不占用章节", async () => {
    const seed = await seedDecision();
    const approve = () =>
      service.createReviewDecision(
        seed.ctx,
        requestContext(),
        decisionCommand(seed, "APPROVED"),
        commandContext()
      );
    let pending: ReturnType<typeof approve> | undefined;
    try {
      await client.system.begin(async (tx) => {
        await tx`select id from projects where id=${seed.projectId} for update`;
        pending = approve();
        await observe(tx);
        // 与确认安排相同的第二把锁。跳过已锁行以直接检出反向持锁，不等死锁检测器挑选牺牲者。
        expect(
          await tx`select id from chapters where id=${seed.chapterId} for update skip locked`
        ).toHaveLength(1);
      });
    } finally {
      await pending;
    }
    expect((await readEvidence(seed)).chapter?.status).toBe("APPROVED");
  });

  it("#507 真实旧接口在两窗审批中只为准确版本保存一次完整决定", async () => {
    const seed = await seedDecision();
    const { ctx, chapterId, projectId, report } = seed;
    const versionId = createUuidV7();
    await withTenantTransaction(ctx, (db) =>
      db.chapterVersions.insertVersion({
        id: versionId,
        tenantId: ctx.tenantId,
        projectId,
        chapterId,
        gitRef: GIT_REF,
        source: "author",
        createdByUserId: ctx.userId
      })
    );
    const approve = () =>
      service.createReviewDecision(
        ctx,
        requestContext(),
        decisionCommand(seed, "APPROVED"),
        commandContext()
      );
    const outcomes = await Promise.allSettled([approve(), approve()]);
    expect(outcomes.filter((x) => x.status === "fulfilled")).toHaveLength(1);
    expect(outcomes.filter((x) => x.status === "rejected")).toMatchObject([
      { reason: { code: "chapter.revision_conflict" } }
    ]);
    const { events } = await readEvidence(seed);
    expect(
      await client.system`select id,user_id,version_id,mode,review_report_id,approved_event_id from chapter_decisions where chapter_id=${chapterId}`
    ).toEqual([
      {
        id: events[0]?.eventId,
        user_id: ctx.userId,
        version_id: versionId,
        mode: "reviewed",
        review_report_id: report.id,
        approved_event_id: events[2]?.eventId
      }
    ]);
    const inspect = (userId: string) =>
      client.app.begin(async (sql) => {
        await sql`select set_config('app.tenant_id',${ctx.tenantId},true),set_config('app.user_id',${userId},true)`;
        return sql`select (select count(*)::int from chapter_reviewed_proofs where chapter_id=${chapterId}) proofs,
          (select count(*)::int from chapter_decisions where chapter_id=${chapterId}) decisions`;
      });
    expect(await inspect(ctx.userId)).toEqual([{ proofs: 1, decisions: 1 }]);
    expect(await inspect(createUuidV7())).toEqual([{ proofs: 0, decisions: 0 }]);
    await client.system`update chapters set git_ref=${OTHER_GIT_REF} where id=${chapterId}`;
    expect(await client.system`select current_version_id from chapters where id=${chapterId}`).toEqual([
      { current_version_id: null }
    ]);
    expect(
      await client.system`select version_id from chapter_decisions where chapter_id=${chapterId}`
    ).toEqual([{ version_id: versionId }]);
  });

  it.each(["APPROVED", "REVISING", "BLOCKED"] as const)(
    "%s 只执行一次合法迁移并写完整用户事件链",
    async (decision) => {
      // 报告建议 must_rollback；APPROVED 用例同时证明用户显式授权优先且报告事实不被改写。
      const seed = await seedDecision({ conclusion: "must_rollback" });
      const rc = requestContext();
      const cc = commandContext();
      const outcome = await service.createReviewDecision(seed.ctx, rc, decisionCommand(seed, decision), cc);
      const expectedDraftSubstate = decision === "REVISING" ? null : "done";

      expect(outcome.replayed).toBe(false);
      if (outcome.replayed) throw new Error("首次用户决策不应 replay");
      expect(outcome.result.chapter).toMatchObject({
        status: decision,
        draftSubstate: expectedDraftSubstate,
        revision: seed.chapterRevision + 1
      });
      expect(outcome.result.latestReview.id).toBe(seed.report.id);

      const stored = await readEvidence(seed);
      expect(stored.chapter).toMatchObject({
        status: decision,
        draftSubstate: expectedDraftSubstate,
        revision: seed.chapterRevision + 1
      });
      expect(stored.report).toMatchObject({ id: seed.report.id, conclusion: "must_rollback" });
      const expectedKinds =
        decision === "APPROVED"
          ? ["review.user_decided", "chapter.status_changed", "chapter.approved"]
          : ["review.user_decided", "chapter.status_changed"];
      expect(stored.events.map((event) => event.kind)).toEqual(expectedKinds);
      expect(
        stored.events.every((event) => event.actorType === "user" && event.actorId === seed.ctx.userId)
      ).toBe(true);
      const userDecision = stored.events[0];
      const statusChanged = stored.events[1];
      if (userDecision === undefined || statusChanged === undefined) {
        throw new Error("用户决策事件链缺失");
      }
      expect(userDecision.payload).toEqual({
        chapter_id: seed.chapterId,
        review_report_id: seed.report.id,
        decision,
        before_chapter_revision: seed.chapterRevision,
        after_chapter_revision: seed.chapterRevision + 1,
        reason: "用户已核对本轮报告"
      });
      expect(statusChanged).toMatchObject({
        causeEventId: userDecision.eventId,
        payload: {
          from_status: "USER_REVIEW",
          to_status: decision,
          before_revision: seed.chapterRevision,
          after_revision: seed.chapterRevision + 1
        }
      });
      if (decision === "APPROVED") {
        expect(stored.events[2]).toMatchObject({
          causeEventId: userDecision.eventId,
          payload: { review_report_id: seed.report.id }
        });
      }

      expect(await readIdempotency(seed.ctx, cc.idempotencyKey)).toMatchObject({
        status: "succeeded",
        response_status: 200,
        response_body: chapterDetailToResource(outcome.result),
        error_code: null
      });
    }
  );

  it("same-key same-hash 返回首次冻结快照；same-key different-hash 稳定冲突且不重复事件", async () => {
    const seed = await seedDecision();
    const cc = commandContext();
    const command = decisionCommand(seed, "APPROVED");
    const first = await service.createReviewDecision(seed.ctx, requestContext(), command, cc);
    expect(first.replayed).toBe(false);

    // 人工模拟成功后资源继续演进；重放仍必须只读首次快照，不能拿当前行重构响应。
    await client.system`
      update chapters
      set title = '后续已变更标题', status = 'REVIEWING', revision = revision + 1, updated_at = now()
      where id = ${seed.chapterId}
    `;
    const replay = await service.createReviewDecision(seed.ctx, requestContext(), command, cc);
    expect(replay).toMatchObject({
      replayed: true,
      responseStatus: 200,
      responseBody: { title: "待用户审核章节", status: "APPROVED", revision: seed.chapterRevision + 1 }
    });

    await expect(
      service.createReviewDecision(seed.ctx, requestContext(), decisionCommand(seed, "BLOCKED"), cc)
    ).rejects.toMatchObject({ code: "request.idempotency_conflict" });
    expect((await readEvidence(seed)).events.map((event) => event.kind)).toEqual([
      "review.user_decided",
      "chapter.status_changed",
      "chapter.approved"
    ]);
  });

  it("两个不同 key 的并发不同决策至多一个成功，败方稳定 revision conflict 且无残留事件", async () => {
    const seed = await seedDecision();
    const outcomes = await Promise.allSettled([
      service.createReviewDecision(
        seed.ctx,
        requestContext(),
        decisionCommand(seed, "APPROVED"),
        commandContext()
      ),
      service.createReviewDecision(
        seed.ctx,
        requestContext(),
        decisionCommand(seed, "BLOCKED"),
        commandContext()
      )
    ]);
    const fulfilled = outcomes.filter((outcome) => outcome.status === "fulfilled");
    const rejected = outcomes.filter((outcome) => outcome.status === "rejected");
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect(rejected[0]?.reason).toMatchObject({ code: "chapter.revision_conflict" });

    const winner = fulfilled[0]?.value;
    if (winner === undefined || winner.replayed) throw new Error("并发胜方应是首次成功结果");
    const stored = await readEvidence(seed);
    expect(stored.chapter).toMatchObject({
      status: winner.result.chapter.status,
      revision: seed.chapterRevision + 1
    });
    expect(stored.events.filter((event) => event.kind === "review.user_decided")).toHaveLength(1);
    expect(stored.events.filter((event) => event.kind === "chapter.status_changed")).toHaveLength(1);
    expect(stored.events.filter((event) => event.kind === "chapter.approved")).toHaveLength(
      winner.result.chapter.status === "APPROVED" ? 1 : 0
    );
  });

  it("报告校验持共享锁到决策提交，维护侧软删不能穿过校验与提交窗口", async () => {
    const seed = await seedDecision();
    const reportLocked = createDeferredSignal();
    const releaseDecision = createDeferredSignal();
    let shouldGate = true;
    const gatedTransaction: WithTenantTransaction = (ctx, fn, options) =>
      withTenantTransaction(
        ctx,
        (db) => {
          const reviewReports: ReviewReportRepository = {
            insertReport: db.reviewReports.insertReport.bind(db.reviewReports),
            findReportById: db.reviewReports.findReportById.bind(db.reviewReports),
            lockReportForReviewDecision: async (reportId) => {
              const report = await db.reviewReports.lockReportForReviewDecision(reportId);
              if (shouldGate) {
                shouldGate = false;
                reportLocked.resolve();
                await releaseDecision.promise;
              }
              return report;
            },
            findLatestByChapter: db.reviewReports.findLatestByChapter.bind(db.reviewReports),
            listReportsByChapter: db.reviewReports.listReportsByChapter.bind(db.reviewReports)
          };
          return fn({ ...db, reviewReports });
        },
        options
      );
    const gatedService = createDecisionService(gatedTransaction);
    const decision = gatedService.createReviewDecision(
      seed.ctx,
      requestContext(),
      decisionCommand(seed, "APPROVED"),
      commandContext()
    );

    await reportLocked.promise;
    const marker = "review_decision_soft_delete_barrier";
    let deleteSettled = false;
    const softDelete = client.system`
      /* review_decision_soft_delete_barrier */
      update review_reports set deleted_at = now() where id = ${seed.report.id}
    `.then(() => {
      deleteSettled = true;
    });
    try {
      await waitForSystemQueryLock(marker);
      expect(deleteSettled).toBe(false);
    } finally {
      releaseDecision.resolve();
    }

    const outcome = await decision;
    await softDelete;
    expect(outcome.replayed).toBe(false);
    if (outcome.replayed) throw new Error("首次用户决策不应 replay");
    expect(outcome.result.chapter).toMatchObject({
      status: "APPROVED",
      revision: seed.chapterRevision + 1
    });
    const stored = await readEvidence(seed);
    expect(stored.report).toBeNull();
    expect(stored.events.map((event) => event.kind)).toEqual([
      "review.user_decided",
      "chapter.status_changed",
      "chapter.approved"
    ]);
  });

  it("随机、软删、跨 tenant 与跨 project/chapter 报告统一 report_not_found，且无业务写", async () => {
    const ctx = await seedTenant();
    const seed = await seedDecision({ ctx });
    const otherSameTenant = await seedDecision({ ctx });
    const otherTenant = await seedDecision();

    for (const reportId of [createUuidV7(), otherSameTenant.report.id, otherTenant.report.id]) {
      await expect(
        service.createReviewDecision(
          seed.ctx,
          requestContext(),
          decisionCommand(seed, "BLOCKED", { reviewReportId: reportId }),
          commandContext()
        )
      ).rejects.toMatchObject({ code: "review.report_not_found" });
    }

    await client.system`update review_reports set deleted_at = now() where id = ${seed.report.id}`;
    await expect(
      service.createReviewDecision(
        seed.ctx,
        requestContext(),
        decisionCommand(seed, "BLOCKED"),
        commandContext()
      )
    ).rejects.toMatchObject({ code: "review.report_not_found" });

    const stored = await readEvidence(seed);
    expect(stored.chapter).toMatchObject({ status: "USER_REVIEW", revision: seed.chapterRevision });
    expect(stored.events).toHaveLength(0);
  });

  it("非最新报告与 reviewed_git_ref 漂移稳定 report_stale，不自动替换报告", async () => {
    const oldReportSeed = await seedDecision();
    const latestId = `${oldReportSeed.report.id.slice(0, 24)}ffffffffffff`;
    const latest = await insertReport(oldReportSeed, { id: latestId, conclusion: "pass" });
    await expect(
      service.createReviewDecision(
        oldReportSeed.ctx,
        requestContext(),
        decisionCommand(oldReportSeed, "APPROVED"),
        commandContext()
      )
    ).rejects.toMatchObject({ code: "review.report_stale" });
    expect(latest.id).not.toBe(oldReportSeed.report.id);

    const gitDrift = await seedDecision();
    await client.system`
      update chapters set git_ref = ${OTHER_GIT_REF}, updated_at = now() where id = ${gitDrift.chapterId}
    `;
    await expect(
      service.createReviewDecision(
        gitDrift.ctx,
        requestContext(),
        decisionCommand(gitDrift, "BLOCKED"),
        commandContext()
      )
    ).rejects.toMatchObject({ code: "review.report_stale" });

    for (const seed of [oldReportSeed, gitDrift]) {
      const stored = await readEvidence(seed);
      expect(stored.chapter).toMatchObject({ status: "USER_REVIEW", revision: seed.chapterRevision });
      expect(stored.events).toHaveLength(0);
    }
  });

  it("锁内按 revision → status → report 顺序拒绝；归属项目软删按 chapter.not_found", async () => {
    const seed = await seedDecision({ status: "APPROVED", chapterRevision: 9 });
    await expect(
      service.createReviewDecision(
        seed.ctx,
        requestContext(),
        decisionCommand(seed, "BLOCKED", {
          chapterRevision: 8,
          reviewReportId: createUuidV7()
        }),
        commandContext()
      )
    ).rejects.toMatchObject({ code: "chapter.revision_conflict" });
    await expect(
      service.createReviewDecision(
        seed.ctx,
        requestContext(),
        decisionCommand(seed, "BLOCKED"),
        commandContext()
      )
    ).rejects.toMatchObject({ code: "chapter.invalid_transition" });

    const deletedProject = await seedDecision();
    await withTenantTransaction(deletedProject.ctx, (db) =>
      db.projects.softDeleteProject(deletedProject.projectId)
    );
    await expect(
      service.createReviewDecision(
        deletedProject.ctx,
        requestContext(),
        decisionCommand(deletedProject, "APPROVED"),
        commandContext()
      )
    ).rejects.toMatchObject({ code: "chapter.not_found" });
  });

  it.each(["event", "idempotency_success"] as const)(
    "%s 最终事务失败会回滚章节与全部事件，same-key 后续可安全 reclaim",
    async (failureTarget) => {
      const seed = await seedDecision();
      const injected: WithTenantTransaction = (ctx, fn, options) =>
        withTenantTransaction(
          ctx,
          (db) => {
            const failingDb: TenantDb = {
              ...db,
              ...(failureTarget === "event"
                ? {
                    eventStore: {
                      append: (event) =>
                        event.kind === "chapter.status_changed"
                          ? Promise.reject(new Error("injected event append failure"))
                          : db.eventStore.append(event),
                      list: db.eventStore.list.bind(db.eventStore),
                      findAutoReviewEventById: db.eventStore.findAutoReviewEventById.bind(db.eventStore),
                      reconcileAutoReviewSettlement: db.eventStore.reconcileAutoReviewSettlement.bind(
                        db.eventStore
                      ),
                      listAutoReviewSettlements: db.eventStore.listAutoReviewSettlements.bind(db.eventStore)
                    }
                  }
                : {
                    idempotency: {
                      readLegacyVersionResponse: db.idempotency.readLegacyVersionResponse.bind(
                        db.idempotency
                      ),
                      hasOperation: db.idempotency.hasOperation.bind(db.idempotency),
                      begin: db.idempotency.begin.bind(db.idempotency),
                      markSucceeded: () => Promise.reject(new Error("injected success terminal failure")),
                      markFailedRetryable: db.idempotency.markFailedRetryable.bind(db.idempotency),
                      markFailedFinal: db.idempotency.markFailedFinal.bind(db.idempotency)
                    }
                  })
            };
            return fn(failingDb);
          },
          options
        );
      const failingService = createDecisionService(injected);
      const cc = commandContext();
      const command = decisionCommand(seed, "APPROVED");

      await expect(
        failingService.createReviewDecision(seed.ctx, requestContext(), command, cc)
      ).rejects.toBeInstanceOf(Error);
      const rolledBack = await readEvidence(seed);
      expect(rolledBack.chapter).toMatchObject({
        status: "USER_REVIEW",
        revision: seed.chapterRevision
      });
      expect(rolledBack.events).toHaveLength(0);
      expect(await readIdempotency(seed.ctx, cc.idempotencyKey)).toMatchObject({
        status: "failed_retryable",
        response_status: 500,
        error_code: "system.unknown"
      });

      const recovered = await service.createReviewDecision(seed.ctx, requestContext(), command, cc);
      expect(recovered.replayed).toBe(false);
      const converged = await readEvidence(seed);
      expect(converged.chapter).toMatchObject({
        status: "APPROVED",
        revision: seed.chapterRevision + 1
      });
      expect(converged.events.map((event) => event.kind)).toEqual([
        "review.user_decided",
        "chapter.status_changed",
        "chapter.approved"
      ]);
    }
  );
});

describe("#329 D2 正式版决定与独立草稿", () => {
  it.each(["APPROVED", "REVISING", "BLOCKED"] as const)(
    "保存 B 后决定 A 为 %s，保留 B 的各列",
    async (decision) => {
      const seed = await seedDecision({ chapterRevision: 7 });
      const { ctx, chapterId } = seed;
      const initial = {
        chapterId,
        expectedRevision: 7,
        expectedBaseGitRef: GIT_REF,
        expectedDraftRevision: 1,
        draftContentTemp: "另存的 B\r\n",
        draftSessionId: createUuidV7()
      };
      await service.saveDraft(ctx, initial);
      const before = await service.getDraft(ctx, chapterId);
      expect(before).toMatchObject({
        draftBaseChapterRevision: 7,
        draftBaseGitRef: GIT_REF,
        draftContentTemp: initial.draftContentTemp,
        draftRevision: 2,
        draftSessionId: initial.draftSessionId
      });
      expect(before.draftUpdatedAt).toBeInstanceOf(Date);
      const key = commandContext();
      const decide = () =>
        service.createReviewDecision(ctx, requestContext(), decisionCommand(seed, decision), key);
      await expect(decide()).resolves.toMatchObject({
        replayed: false,
        result: { chapter: { status: decision, revision: 8, gitRef: GIT_REF } }
      });
      await expect(decide()).resolves.toMatchObject({ replayed: true });
      expect(await service.getDraft(ctx, chapterId)).toEqual(before);
      const evidence = await readEvidence(seed);
      const old = {
        ...initial,
        expectedDraftRevision: 2,
        draftSessionId: createUuidV7(),
        draftContentTemp: "竞争正文"
      };
      const fresh = { ...old, expectedRevision: 8 };
      const adopt = { ...fresh, adoptCurrentBase: true as const };
      await expect(service.saveDraft(ctx, old)).rejects.toMatchObject({
        code: "chapter.revision_conflict"
      });
      const conflict = {
        code: "chapter.draft_base_conflict",
        httpStatus: 409,
        params: { chapter_id: chapterId, reason: "changed" },
        current: {
          draft_base_chapter_revision: 7,
          draft_base_git_ref: GIT_REF,
          draft_content_temp: initial.draftContentTemp
        }
      };
      await expect(service.saveDraft(ctx, fresh)).rejects.toMatchObject(conflict);
      await expect(
        service.publish(
          ctx,
          requestContext(),
          {
            chapterId,
            chapterRevision: 8,
            baseGitRef: GIT_REF,
            draftRevision: 2,
            commitMessage: "[author] edit: 发布旧稿",
            submitForReview: false
          },
          { operationType: "chapter.publish", idempotencyKey: `chapter.publish:${createUuidV7()}` }
        )
      ).rejects.toMatchObject(conflict);
      expect(await readEvidence(seed)).toEqual(evidence);
      expect(await service.getDraft(ctx, chapterId)).toEqual(before);
      await expect(service.saveDraft(ctx, adopt)).resolves.toMatchObject({
        draftBaseChapterRevision: 8,
        draftBaseGitRef: GIT_REF,
        draftRevision: 3
      });
      await expect(service.saveDraft(ctx, adopt)).rejects.toMatchObject({
        code: "chapter.draft_revision_conflict"
      });
      const continued = { ...fresh, expectedDraftRevision: 3, draftContentTemp: "接着写 B" };
      await expect(service.saveDraft(ctx, continued)).resolves.toMatchObject({ draftRevision: 4 });
      expect(await service.getDraft(ctx, chapterId)).toMatchObject({
        draftBaseChapterRevision: 8,
        draftBaseGitRef: GIT_REF,
        draftRevision: 4,
        draftContentTemp: continued.draftContentTemp
      });
    }
  );

  it("决定先提交，旧首存即使带采用标记也不得创建草稿", async () => {
    const seed = await seedDecision({ chapterRevision: 7 });
    const { ctx, chapterId } = seed;
    const before = await service.getDraft(ctx, chapterId);
    await service.createReviewDecision(
      ctx,
      requestContext(),
      decisionCommand(seed, "APPROVED"),
      commandContext()
    );
    const old = {
      chapterId,
      expectedRevision: 7,
      expectedBaseGitRef: GIT_REF,
      expectedDraftRevision: 1,
      draftSessionId: createUuidV7(),
      draftContentTemp: "迟到的 B"
    };
    for (const input of [old, { ...old, adoptCurrentBase: true as const }]) {
      await expect(service.saveDraft(ctx, input)).rejects.toMatchObject({
        code: "chapter.revision_conflict",
        httpStatus: 409
      });
    }
    expect(await service.getDraft(ctx, chapterId)).toEqual(before);
  });
});
