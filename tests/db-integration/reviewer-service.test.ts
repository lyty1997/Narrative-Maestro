/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：使用真实 PostgreSQL 验证 Reviewer textual 及其向显式用户决策交接的状态与审计链。
 */

import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { Hono } from "hono";

import {
  buildSystemDb,
  buildTenantDb,
  autoReviewIdempotencyKey,
  createAutoReviewCoordinator,
  createChapterService,
  createContentSafetyService,
  createContextOrchestrator,
  createDbClient,
  createIdempotentUnitOfWork,
  createPgTransactions,
  createReviewerContextSource,
  createReviewerService,
  DomainError,
  loadDbPoolConfigFromEnv,
  resolveAutoReviewRequest,
  ReviewerGatewayError
} from "@narrative-maestro/core";
import type {
  ChapterService,
  AutoReviewScanSource,
  CommandContext,
  DbClient,
  GitContentStore,
  GitHistoryReader,
  ReviewerGatewayStreamEvent,
  ReviewerLlmGatewayPort,
  ReviewerService,
  TenantContext,
  TenantDb,
  WithSystemTransaction,
  WithTenantTransaction
} from "@narrative-maestro/core";
import { ReviewReportSummarySchema, createUuidV7 } from "@narrative-maestro/shared";
import type { InternalReviewConclusion, LlmMessage, UUIDv7 } from "@narrative-maestro/shared";

import {
  chapterDetailToResource,
  toChapterConflictCurrent
} from "../../apps/api/src/lib/wire/chapter-mapper.ts";
import { reviewReportRecordToSummary } from "../../apps/api/src/lib/wire/reviewer-mapper.ts";
import { createChapterRoutes } from "../../apps/api/src/routes/chapters.ts";
import { onError } from "../../apps/api/src/middleware/error-handler.ts";
import { rootLogger } from "../../apps/api/src/lib/logger.ts";
import type { AppEnv } from "../../apps/api/src/types.ts";
import { createUnexpectedOutlineService } from "../helpers/outline-service.ts";

const MODEL = "mock-reviewer";
const GIT_REF = "abcdef1234567890abcdef1234567890abcdef12";
const CURRENT_BODY = "雨停了。\n\n她推开旧宅的门。\n\n钟声从地下传来。";
const execFileAsync = promisify(execFile);

interface ReviewerSeed {
  readonly ctx: TenantContext;
  readonly projectId: string;
  readonly volumeId: string;
  readonly chapterId: string;
  readonly chapterRevision: number;
  readonly gitRef: string;
  readonly ruleId: string;
  readonly intentId: string;
  readonly autoReviewRequestId: string;
}

interface FakeGatewayOptions {
  readonly output?: (chapterId: string, callNo: number, messages: readonly LlmMessage[]) => unknown;
  readonly afterCall?: (callNo: number) => Promise<void>;
  readonly rawContent?: string;
  readonly failWithContentFilter?: boolean;
  readonly successfulAttemptNo?: 1 | 2;
  readonly inputBudgetTokens?: number;
}

interface FakeGateway extends ReviewerLlmGatewayPort {
  readonly calls: number;
  readonly messages: readonly LlmMessage[];
  readonly messageBatches: readonly (readonly LlmMessage[])[];
}

interface GitFileFixture {
  readonly repoPath: string;
  readonly path: string;
  readonly ref: string;
  readonly content: string;
}

interface GitRead {
  readonly repoPath: string;
  readonly path: string;
  readonly ref: string;
}

interface ReviewerHarness {
  readonly service: ReviewerService;
  readonly gateway: FakeGateway;
  readonly gitReads: readonly GitRead[];
  readonly taskId: UUIDv7;
  readonly reportId: UUIDv7;
}

interface RecentChapterFixture {
  readonly id: UUIDv7;
  readonly chapterNumber: number;
  readonly gitRef: string;
  readonly body: string;
}

interface ReviewerRecentSeed extends ReviewerSeed {
  readonly recentChapters: readonly RecentChapterFixture[];
  readonly gitFiles: readonly GitFileFixture[];
}

let client: DbClient;
let withTenantTransaction: WithTenantTransaction;
let withSystemTransaction: WithSystemTransaction;

function scanSourceFromTransaction(transaction: WithSystemTransaction): AutoReviewScanSource {
  return {
    withScan: (fn) => transaction((system) => fn(system.autoReviewScan)),
    close: () => Promise.resolve()
  };
}

function scanOnlyRequest(requestId: string): AutoReviewScanSource {
  return scanSourceFromTransaction((fn) =>
    withSystemTransaction((system) =>
      fn({
        ...system,
        autoReviewScan: {
          findUnsettledAutoReviewRequest: (id) => system.autoReviewScan.findUnsettledAutoReviewRequest(id),
          listUnsettledAutoReviewRequests: async () => {
            const found = await system.autoReviewScan.findUnsettledAutoReviewRequest(requestId);
            if (found?.kind !== "item") throw new Error("测试请求未被扫描到");
            return { items: [found.item], invalid: [], nextCursor: null };
          }
        }
      })
    )
  );
}

beforeAll(async () => {
  client = await createDbClient(loadDbPoolConfigFromEnv(process.env));
  const transactions = createPgTransactions({ client, buildTenantDb, buildSystemDb });
  withTenantTransaction = transactions.withTenantTransaction;
  withSystemTransaction = transactions.withSystemTransaction;
});

afterAll(async () => {
  await client.close();
});

async function seedReviewer(): Promise<ReviewerSeed> {
  const userId = createUuidV7();
  const tenantId = createUuidV7();
  const projectId = createUuidV7();
  const volumeId = createUuidV7();
  const chapterId = createUuidV7();
  const ruleId = createUuidV7();
  const intentId = createUuidV7();
  await client.system`insert into users (id, email) values (${userId}, ${`${userId}@reviewer.test`})`;
  await withSystemTransaction((system) =>
    system.tenants.insertTenantWithOwner({
      id: tenantId,
      name: `reviewer-${tenantId.slice(0, 8)}`,
      ownerUserId: userId
    })
  );
  const ctx: TenantContext = { tenantId, userId, userName: "Reviewer Tester" };
  const chapterRevision = 7;
  const request = await withTenantTransaction(ctx, async (db) => {
    await db.projects.insertProject({
      id: projectId,
      tenantId,
      title: `reviewer-project-${projectId}`,
      templateId: "xuanhuan",
      guidanceLevel: "balanced",
      autoAdvance: false,
      monthlyCostLimitMicrounits: 30_000_000,
      gitRepoPath: `repos/${projectId}`
    });
    await db.volumes.insertVolume({
      id: volumeId,
      tenantId,
      projectId,
      volumeNumber: 1,
      title: "第一卷",
      goal: "找到旧宅中的线索",
      conflict: "时间正在耗尽",
      climax: "地下室的门被打开",
      hook: "钟声来自未来",
      chapterRange: "[1,100001)",
      relatedPlotlines: [],
      metadata: {}
    });
    await db.chapters.insertChapter({
      id: chapterId,
      tenantId,
      projectId,
      volumeId,
      chapterNumber: 1,
      title: "旧宅钟声"
    });
    const basis = {
      v: 1 as const,
      rule_id: ruleId,
      rule_revision: 1,
      detailed_outline: "旧宅调查",
      writing_constraints: { voice: "第一人称" },
      hook_design: { author_intents: [{ id: intentId, kind: "suspense", summary: "保留钟声悬念" }] },
      author_intent_ids: [intentId]
    };
    await db.rules.insertRule({
      id: ruleId,
      tenantId,
      projectId,
      volumeId,
      chapterNumber: 1,
      detailedOutline: basis.detailed_outline,
      writingConstraints: basis.writing_constraints,
      hookDesign: basis.hook_design
    });
    const cause = await db.eventStore.append({
      tenantId,
      projectId,
      kind: "chapter.generated",
      actorType: "writer",
      actorId: userId,
      entityRef: { kind: "chapter", id: chapterId },
      gitRef: GIT_REF,
      payload: {
        git_ref: GIT_REF,
        task_id: createUuidV7(),
        rule_id: ruleId,
        rule_revision: 1,
        base_git_ref: null,
        content_hash: "a".repeat(64),
        change_size: 1
      }
    });
    return db.eventStore.append({
      tenantId,
      projectId,
      kind: "review.auto_requested",
      actorType: "system",
      entityRef: { kind: "chapter", id: chapterId },
      causeEventId: cause.eventId,
      gitRef: GIT_REF,
      payload: {
        chapter_id: chapterId,
        chapter_revision: chapterRevision,
        git_ref: GIT_REF,
        round: "textual",
        source: "writer_generated",
        requested_by_user_id: userId,
        review_basis: basis
      }
    });
  });
  await client.system`
    update chapters
    set status = 'REVIEWING', git_ref = ${GIT_REF}, revision = ${chapterRevision}, updated_at = now()
    where id = ${chapterId}
  `;
  return {
    ctx,
    projectId,
    volumeId,
    chapterId,
    chapterRevision,
    gitRef: GIT_REF,
    ruleId,
    intentId,
    autoReviewRequestId: request.eventId
  };
}

async function seedReviewerWithRecentChapters(): Promise<ReviewerRecentSeed> {
  const seed = await seedReviewer();
  const recentChapters: readonly RecentChapterFixture[] = [
    {
      id: createUuidV7(),
      chapterNumber: 1,
      gitRef: "1111111111111111111111111111111111111111",
      body: "第一章唯一正文。\n\n第一章的第二段。"
    },
    {
      id: createUuidV7(),
      chapterNumber: 2,
      gitRef: "2222222222222222222222222222222222222222",
      body: "第二章唯一正文。\n\n第二章的第二段。"
    },
    {
      id: createUuidV7(),
      chapterNumber: 3,
      gitRef: "3333333333333333333333333333333333333333",
      body: "第三章唯一正文。\n\n第三章的第二段。"
    }
  ];
  const otherVolumeId = createUuidV7();
  const otherVolumeChapterId = createUuidV7();
  const otherProjectId = createUuidV7();
  const otherProjectVolumeId = createUuidV7();
  const otherProjectChapterId = createUuidV7();

  await client.system`
    update chapters
    set chapter_number = 5
    where id = ${seed.chapterId}
  `;
  await withTenantTransaction(seed.ctx, async (db) => {
    for (const recent of recentChapters) {
      await db.chapters.insertChapter({
        id: recent.id,
        tenantId: seed.ctx.tenantId,
        projectId: seed.projectId,
        volumeId: seed.volumeId,
        chapterNumber: recent.chapterNumber,
        title: `最近第 ${String(recent.chapterNumber)} 章`
      });
    }
    await db.volumes.insertVolume({
      id: otherVolumeId,
      tenantId: seed.ctx.tenantId,
      projectId: seed.projectId,
      volumeNumber: 2,
      title: "同项目干扰卷",
      goal: "",
      conflict: "",
      climax: "",
      hook: "",
      chapterRange: "[4,5)",
      relatedPlotlines: [],
      metadata: {}
    });
    await db.chapters.insertChapter({
      id: otherVolumeChapterId,
      tenantId: seed.ctx.tenantId,
      projectId: seed.projectId,
      volumeId: otherVolumeId,
      chapterNumber: 4,
      title: "同项目其他卷干扰章"
    });
    await db.projects.insertProject({
      id: otherProjectId,
      tenantId: seed.ctx.tenantId,
      title: `reviewer-distractor-${otherProjectId}`,
      templateId: "xuanhuan",
      guidanceLevel: "balanced",
      autoAdvance: false,
      monthlyCostLimitMicrounits: 30_000_000,
      gitRepoPath: `repos/${otherProjectId}`
    });
    await db.volumes.insertVolume({
      id: otherProjectVolumeId,
      tenantId: seed.ctx.tenantId,
      projectId: otherProjectId,
      volumeNumber: 1,
      title: "干扰卷",
      goal: "",
      conflict: "",
      climax: "",
      hook: "",
      chapterRange: "[1,100001)",
      relatedPlotlines: [],
      metadata: {}
    });
    await db.chapters.insertChapter({
      id: otherProjectChapterId,
      tenantId: seed.ctx.tenantId,
      projectId: otherProjectId,
      volumeId: otherProjectVolumeId,
      chapterNumber: 3,
      title: "其他项目干扰章"
    });
  });
  for (const recent of recentChapters) {
    await client.system`
      update chapters
      set status = 'APPROVED', git_ref = ${recent.gitRef}, revision = 3, updated_at = now()
      where id = ${recent.id}
    `;
  }
  await client.system`
    update chapters
    set status = 'APPROVED', git_ref = ${"4444444444444444444444444444444444444444"}, revision = 3,
        updated_at = now()
    where id = ${otherVolumeChapterId}
  `;
  await client.system`
    update chapters
    set status = 'APPROVED', git_ref = ${"9999999999999999999999999999999999999999"}, revision = 3,
        updated_at = now()
    where id = ${otherProjectChapterId}
  `;

  const repoPath = `repos/${seed.projectId}`;
  return {
    ...seed,
    recentChapters,
    gitFiles: [
      {
        repoPath,
        path: "chapters/v01/ch005.md",
        ref: seed.gitRef,
        content: CURRENT_BODY
      },
      ...recentChapters.map((chapter): GitFileFixture => ({
        repoPath,
        path: `chapters/v01/ch${String(chapter.chapterNumber).padStart(3, "0")}.md`,
        ref: chapter.gitRef,
        content: chapter.body
      }))
    ]
  };
}

function validOutput(chapterId: string, conclusion: InternalReviewConclusion = "proceed_with_issues") {
  const nonBlockingSeverity = conclusion === "pass" ? ("normal" as const) : ("important" as const);
  const requiresBlocking = conclusion === "must_revise" || conclusion === "must_rollback";
  return {
    conclusion,
    overall_recommendation:
      conclusion === "pass"
        ? "continue"
        : conclusion === "must_rollback"
          ? "rollback_outline"
          : "local_revise",
    issues: [
      {
        dimension: "style",
        severity: requiresBlocking ? ("blocking" as const) : nonBlockingSeverity,
        summary: "连续短句削弱了紧张感。",
        evidence_refs: [{ kind: "chapter_paragraph", chapter_id: chapterId, paragraph_range: [1, 2] }],
        reasoning_summary: "两个相邻段落使用了相同节奏。",
        suggestion: "在第二段加入动作细节以改变节奏。",
        blocks_next_chapter: requiresBlocking
      },
      {
        dimension: "character_behavior",
        severity: "normal",
        summary: "主角进入旧宅的动机呈现较晚。",
        evidence_refs: [{ kind: "chapter_paragraph", chapter_id: chapterId, paragraph_range: [2, 2] }],
        reasoning_summary: "行动先于明确动机出现。",
        suggestion: "在推门前补一处目标提示。",
        blocks_next_chapter: false
      },
      {
        dimension: "consistency_textual",
        severity: nonBlockingSeverity,
        summary: "钟声方位需要更明确的衔接。",
        evidence_refs: [{ kind: "chapter_paragraph", chapter_id: chapterId, paragraph_range: [2, 3] }],
        reasoning_summary: "旧宅入口与地下声源之间缺少空间过渡。",
        suggestion: "增加一处声音由近及远的定位描写。",
        blocks_next_chapter: false
      }
    ]
  };
}

function firstOutputIssue(output: ReturnType<typeof validOutput>) {
  const issue = output.issues[0];
  if (issue === undefined) throw new Error("Reviewer 测试输出缺少 issue");
  return issue;
}

function firstOutputEvidence(output: ReturnType<typeof validOutput>) {
  const evidenceRef = firstOutputIssue(output).evidence_refs[0];
  if (evidenceRef === undefined) throw new Error("Reviewer 测试输出缺少 evidence");
  return evidenceRef;
}

function createFakeGateway(options: Readonly<FakeGatewayOptions> = {}): FakeGateway {
  let calls = 0;
  let messages: readonly LlmMessage[] = [];
  const messageBatches: (readonly LlmMessage[])[] = [];
  return {
    get calls() {
      return calls;
    },
    get messages() {
      return messages;
    },
    get messageBatches() {
      return messageBatches;
    },
    planCall: () => ({
      model: MODEL,
      inputBudgetTokens: options.inputBudgetTokens ?? 16_000,
      maxOutputTokens: 4_000,
      contextWindowTokens: 32_000
    }),
    async callStream(meterContext, request, observer, callOptions) {
      calls += 1;
      messages = request.messages;
      messageBatches.push(request.messages);
      callOptions.executionSignal.throwIfAborted();
      const callId = createUuidV7();
      if (options.failWithContentFilter === true) {
        const usage = await withTenantTransaction(
          { tenantId: meterContext.tenantId, userId: meterContext.userId },
          (db) =>
            db.usage.appendUsageEvent({
              tenantId: meterContext.tenantId,
              userId: meterContext.userId,
              projectId: meterContext.projectId,
              chapterId: meterContext.chapterId,
              callId,
              taskId: request.taskId,
              taskKind: request.taskKind,
              provider: "mock_reviewer",
              modelRequested: request.model ?? MODEL,
              modelUsed: request.model ?? MODEL,
              status: "failed",
              isByok: false,
              inputTokens: 30,
              outputTokens: 0,
              cacheHitTokens: 0,
              cacheCreationTokens: 0,
              costMicrounits: 0,
              currency: "CNY",
              traceId: request.traceId,
              errorCode: "llm.content_filtered",
              periodMonth: "2026-08-01"
            })
        );
        throw new ReviewerGatewayError("llm.content_filtered", false, {}, [usage.id], {
          callId,
          attemptNo: 1,
          retryCount: 0
        });
      }
      const selected =
        options.output?.(meterContext.chapterId, calls, request.messages) ??
        validOutput(meterContext.chapterId);
      const content = options.rawContent ?? JSON.stringify(selected);
      const usageEventIds: UUIDv7[] = [];
      const successfulAttemptNo = options.successfulAttemptNo ?? 1;
      if (successfulAttemptNo === 2) {
        const failedUsage = await withTenantTransaction(
          { tenantId: meterContext.tenantId, userId: meterContext.userId },
          (db) =>
            db.usage.appendUsageEvent({
              tenantId: meterContext.tenantId,
              userId: meterContext.userId,
              projectId: meterContext.projectId,
              chapterId: meterContext.chapterId,
              callId,
              taskId: request.taskId,
              taskKind: request.taskKind,
              provider: "mock_reviewer",
              modelRequested: request.model ?? MODEL,
              modelUsed: request.model ?? MODEL,
              status: "failed",
              isByok: false,
              inputTokens: 30,
              outputTokens: 0,
              cacheHitTokens: 0,
              cacheCreationTokens: 0,
              costMicrounits: 0,
              currency: "CNY",
              traceId: request.traceId,
              errorCode: "llm.provider_unavailable",
              periodMonth: "2026-08-01"
            })
        );
        usageEventIds.push(failedUsage.id);
        await observer.onEvent({
          type: "usage",
          attempt: { callId, usageEventId: failedUsage.id }
        });
      }
      const finalCallId = successfulAttemptNo === 1 ? callId : createUuidV7();
      await observer.onEvent({ type: "content", text: content, contentOffset: content.length });
      const usage = await withTenantTransaction(
        { tenantId: meterContext.tenantId, userId: meterContext.userId },
        (db) =>
          db.usage.appendUsageEvent({
            tenantId: meterContext.tenantId,
            userId: meterContext.userId,
            projectId: meterContext.projectId,
            chapterId: meterContext.chapterId,
            callId: finalCallId,
            taskId: request.taskId,
            taskKind: request.taskKind,
            provider: "mock_reviewer",
            modelRequested: request.model ?? MODEL,
            modelUsed: request.model ?? MODEL,
            status: "succeeded",
            isByok: false,
            inputTokens: 30,
            outputTokens: 20,
            cacheHitTokens: 0,
            cacheCreationTokens: 0,
            costMicrounits: 0,
            currency: "CNY",
            traceId: request.traceId,
            errorCode: null,
            periodMonth: "2026-08-01"
          })
      );
      const usageEvent: ReviewerGatewayStreamEvent = {
        type: "usage",
        attempt: { callId: finalCallId, usageEventId: usage.id }
      };
      await observer.onEvent(usageEvent);
      usageEventIds.push(usage.id);
      await options.afterCall?.(calls);
      return {
        content,
        finalAttempt: {
          callId: finalCallId,
          attemptNo: successfulAttemptNo,
          retryCount: successfulAttemptNo - 1
        },
        usageEventIds
      };
    }
  };
}

function createGitStore(fixtures?: readonly GitFileFixture[]): {
  readonly store: GitContentStore;
  readonly reads: readonly GitRead[];
} {
  const reads: GitRead[] = [];
  return {
    reads,
    store: {
      getFile: (repoPath, path, ref) => {
        reads.push({ repoPath, path, ref });
        const fixture = fixtures?.find(
          (candidate) => candidate.repoPath === repoPath && candidate.path === path && candidate.ref === ref
        );
        if (fixtures !== undefined && fixture === undefined) return Promise.resolve(null);
        const content = fixture?.content ?? CURRENT_BODY;
        return Promise.resolve({ content, blobSha: `blob-${ref}`, lastCommitSha: ref });
      },
      commitFile: () => Promise.reject(new Error("Reviewer 不应提交 Git 文件"))
    }
  };
}

const unusedDecisionGit: GitContentStore & GitHistoryReader = {
  getFile: () => Promise.reject(new Error("用户审核决策不应读取 Gitea")),
  commitFile: () => Promise.reject(new Error("用户审核决策不应写 Gitea")),
  listCommits: () => Promise.reject(new Error("用户审核决策不应读取 Gitea 历史"))
};

function createDecisionService(): ChapterService {
  const { withIdempotentUnitOfWork } = createIdempotentUnitOfWork({ withTenantTransaction });
  return createChapterService({
    withTenantTransaction,
    withIdempotentUnitOfWork,
    gitContentStore: unusedDecisionGit,
    gitHistoryReader: unusedDecisionGit,
    contentSafetyService: createContentSafetyService([
      { term: "__reviewer_decision_flow_test_only__", severity: "critical", category: "test" }
    ]),
    toChapterSnapshot: (chapter): unknown => ({ id: chapter.id }),
    toChapterReviewDecisionSnapshot: chapterDetailToResource,
    toChapterVersionSnapshot: (result): unknown => ({ sha: result.version.gitRef }),
    toChapterConflictCurrent,
    toRuleConflictCurrent: (rule): unknown => ({ id: rule.id, revision: rule.revision })
  });
}

function createHarness(
  options: Readonly<
    FakeGatewayOptions & {
      withTransaction?: WithTenantTransaction;
      reviewerWithTransaction?: WithTenantTransaction;
      quotaError?: DomainError;
      gitFiles?: readonly GitFileFixture[];
    }
  > = {}
): ReviewerHarness {
  const taskId = createUuidV7();
  const reportId = createUuidV7();
  const gateway = createFakeGateway(options);
  const git = createGitStore(options.gitFiles);
  const reviewerSource = createReviewerContextSource({
    withTenantTransaction: options.reviewerWithTransaction ?? withTenantTransaction,
    gitContentStore: git.store,
    toChapterConflictCurrent
  });
  const contextOrchestrator = createContextOrchestrator({
    source: {
      loadWriterContext: () => Promise.reject(new Error("Reviewer 测试不应读取 Writer 来源"))
    },
    reviewerSource,
    toRuleConflictCurrent: () => ({})
  });
  const service = createReviewerService({
    withTenantTransaction: options.withTransaction ?? withTenantTransaction,
    contextOrchestrator,
    gateway,
    quotaPreflight: {
      assertAllowed: () =>
        options.quotaError === undefined ? Promise.resolve() : Promise.reject(options.quotaError)
    },
    toChapterConflictCurrent,
    toReviewSnapshot: reviewReportRecordToSummary,
    createTaskId: () => taskId,
    createReportId: () => reportId,
    createIssueId: createUuidV7
  });
  return { service, gateway, gitReads: git.reads, taskId, reportId };
}

function command(seed: Readonly<ReviewerSeed>, overrides: Record<string, unknown> = {}) {
  return {
    autoReviewRequestId: seed.autoReviewRequestId,
    chapterId: seed.chapterId,
    chapterRevision: seed.chapterRevision,
    gitRef: seed.gitRef,
    round: "textual" as const,
    ...overrides
  };
}

function requestContext() {
  return { requestId: createUuidV7(), traceId: createUuidV7(), startedAt: new Date() };
}

function commandContext(key: string) {
  return { operationType: "chapter.review" as const, idempotencyKey: `chapter.review:${key}` };
}

function decisionCommandContext(key = createUuidV7()): CommandContext {
  return {
    operationType: "chapter.review.decision.create",
    idempotencyKey: `chapter.review.decision.create:${key}`
  };
}

async function evidence(seed: Readonly<ReviewerSeed>, taskId: UUIDv7, traceId?: string) {
  return withTenantTransaction(seed.ctx, async (db) => ({
    chapter: await db.chapters.findChapterById(seed.chapterId),
    report: await db.reviewReports.findLatestByChapter(seed.projectId, seed.chapterId),
    usage: await db.usage.listTaskUsage(taskId, seed.chapterId),
    taskEvents: await db.eventStore.list({ streamId: `agent_task:${taskId}`, limit: 20 }),
    chapterEvents: await db.eventStore.list({
      entityRef: { kind: "chapter", id: seed.chapterId },
      limit: 20
    }),
    traceEvents: traceId === undefined ? [] : await db.eventStore.list({ traceId, limit: 20 })
  }));
}

describe("ReviewerService textual 真 PG 纵切", () => {
  it("Rule 后续修改不改变已冻结的 prompt、任务与报告，审核链不读取 current Rule", async () => {
    const seed = await seedReviewer();
    const changed = await withTenantTransaction(seed.ctx, (db) =>
      db.rules.updateRule({
        ruleId: seed.ruleId,
        expectedRevision: 1,
        detailedOutline: "后来的新细纲",
        writingConstraints: { voice: "第三人称" },
        hookDesign: { author_intents: [{ id: createUuidV7(), kind: "foreshadowing", summary: "新意图" }] }
      })
    );
    expect(changed?.revision).toBe(2);
    const forbiddenRules: WithTenantTransaction = (ctx, fn, options) =>
      withTenantTransaction(
        ctx,
        (db) =>
          fn({
            ...db,
            rules: new Proxy(db.rules, {
              get() {
                throw new Error("审核不应读取 current Rule");
              }
            })
          }),
        options
      );
    const harness = createHarness({
      withTransaction: forbiddenRules,
      reviewerWithTransaction: forbiddenRules
    });
    try {
      const outcome = await harness.service.review(
        seed.ctx,
        requestContext(),
        command(seed),
        commandContext(seed.autoReviewRequestId)
      );
      if (outcome.replayed) throw new Error("首次审核不应 replay");
      const prompt = harness.gateway.messages.map((message) => message.content).join("\n");
      expect(prompt).toContain("旧宅调查");
      expect(prompt).toContain("第一人称");
      expect(prompt).toContain("保留钟声悬念");
      expect(prompt).not.toContain("后来的新细纲");
      expect(prompt).not.toContain("第三人称");
      expect(prompt).not.toContain("新意图");
      expect(outcome.result).toMatchObject({
        reviewedRuleId: seed.ruleId,
        reviewedRuleRevision: 1,
        reviewedAuthorIntentIds: [seed.intentId]
      });
      const stored = await evidence(seed, harness.taskId);
      expect(stored.taskEvents.find((event) => event.kind === "agent.task_started")).toMatchObject({
        kindVersion: 3,
        causeEventId: seed.autoReviewRequestId,
        payload: {
          source_snapshot: { rule_id: seed.ruleId, rule_revision: 1, author_intent_ids: [seed.intentId] }
        }
      });
    } finally {
      await harness.service.close();
    }
  });

  it("并发 dispatch 只允许一个 provider，其他请求 in-progress 或同身份 replay", async () => {
    const seed = await seedReviewer();
    let enter = (): void => undefined;
    let release = (): void => undefined;
    const entered = new Promise<void>((resolve) => {
      enter = resolve;
    });
    const wait = new Promise<void>((resolve) => {
      release = resolve;
    });
    const harness = createHarness({
      afterCall: async () => {
        enter();
        await wait;
      }
    });
    const key = commandContext(seed.autoReviewRequestId);
    try {
      const first = harness.service.review(seed.ctx, requestContext(), command(seed), key);
      await entered;
      try {
        await expect(
          harness.service.review(seed.ctx, requestContext(), command(seed), key)
        ).rejects.toMatchObject({
          code: "request.idempotency_in_progress"
        });
      } finally {
        release();
      }
      const completed = await first;
      expect(completed.replayed).toBe(false);
      expect((await harness.service.review(seed.ctx, requestContext(), command(seed), key)).replayed).toBe(
        true
      );
      const stored = await evidence(seed, harness.taskId);
      expect(harness.gateway.calls).toBe(1);
      expect(stored.usage).toHaveLength(1);
      expect(stored.chapterEvents.filter((event) => event.kind === "review.report_created")).toHaveLength(1);
    } finally {
      release();
      await harness.service.close();
    }
  });

  it("两个 Coordinator 同时扫描同一 PG 请求，只产生一个 provider 与完整审核链", async () => {
    const seed = await seedReviewer();
    let releaseScans = (): void => undefined;
    const scanBarrier = new Promise<void>((resolve) => {
      releaseScans = resolve;
    });
    let scans = 0;
    let releaseProvider = (): void => undefined;
    let providerEntered = (): void => undefined;
    const providerWait = new Promise<void>((resolve) => {
      releaseProvider = resolve;
    });
    const entered = new Promise<void>((resolve) => {
      providerEntered = resolve;
    });
    const first = createHarness({
      afterCall: async () => {
        providerEntered();
        await providerWait;
      }
    });
    const second = createHarness({
      afterCall: async () => {
        providerEntered();
        await providerWait;
      }
    });
    const targeted: WithSystemTransaction = (fn) =>
      withSystemTransaction((system) =>
        fn({
          ...system,
          autoReviewScan: {
            findUnsettledAutoReviewRequest: (id) => system.autoReviewScan.findUnsettledAutoReviewRequest(id),
            listUnsettledAutoReviewRequests: async () => {
              const found = await system.autoReviewScan.findUnsettledAutoReviewRequest(
                seed.autoReviewRequestId
              );
              if (found?.kind !== "item") throw new Error("测试请求未被扫描到");
              scans += 1;
              if (scans === 2) releaseScans();
              await scanBarrier;
              return { items: [found.item], invalid: [], nextCursor: null };
            }
          }
        })
      );
    const diagnostics: unknown[] = [];
    const a = createAutoReviewCoordinator({
      scanSource: scanSourceFromTransaction(targeted),
      reviewerService: first.service,
      onDiagnostic: (event) => diagnostics.push(event)
    });
    const b = createAutoReviewCoordinator({
      scanSource: scanSourceFromTransaction(targeted),
      reviewerService: second.service,
      onDiagnostic: (event) => diagnostics.push(event)
    });
    try {
      a.start();
      b.start();
      await entered;
      await vi.waitFor(
        () => {
          expect(diagnostics).toContainEqual(
            expect.objectContaining({
              event: "auto_review.dispatch_failed",
              code: "request.idempotency_in_progress"
            })
          );
        },
        { timeout: 10_000, interval: 25 }
      );
      expect(first.gateway.calls + second.gateway.calls).toBe(1);
      releaseProvider();
      const winner = first.gateway.calls === 1 ? first : second;
      await vi.waitFor(
        async () => {
          const stored = await evidence(seed, winner.taskId);
          expect(stored.chapterEvents.filter((event) => event.kind === "review.report_created")).toHaveLength(
            1
          );
          expect(stored.usage).toHaveLength(1);
          expect(stored.taskEvents.filter((event) => event.kind === "agent.task_completed")).toHaveLength(1);
        },
        { timeout: 10_000, interval: 25 }
      );
    } finally {
      releaseScans();
      releaseProvider();
      await Promise.all([a.close(), b.close(), first.service.close(), second.service.close()]);
    }
  });

  it("丢失唤醒由周期扫描恢复，停机后已提交请求由重启扫描恢复", async () => {
    let target: string | undefined;
    let scans = 0;
    const targeted: WithSystemTransaction = (fn) =>
      withSystemTransaction((system) =>
        fn({
          ...system,
          autoReviewScan: {
            findUnsettledAutoReviewRequest: (id) => system.autoReviewScan.findUnsettledAutoReviewRequest(id),
            listUnsettledAutoReviewRequests: async () => {
              scans += 1;
              const found =
                target === undefined
                  ? null
                  : await system.autoReviewScan.findUnsettledAutoReviewRequest(target);
              if (found?.kind === "invalid") throw new Error("测试 request 不应损坏");
              return { items: found === null ? [] : [found.item], invalid: [], nextCursor: null };
            }
          }
        })
      );
    const diagnostics: unknown[] = [];
    const first = createHarness();
    const running = createAutoReviewCoordinator({
      scanSource: scanSourceFromTransaction(targeted),
      reviewerService: first.service,
      intervalMs: 50,
      onDiagnostic: (event) => diagnostics.push(event)
    });
    try {
      running.start();
      await vi.waitFor(() => {
        expect(scans).toBeGreaterThanOrEqual(1);
      });
      // 事实提交后不发送 wake，模拟通知丢失。
      const lostWake = await seedReviewer();
      target = lostWake.autoReviewRequestId;
      await vi.waitFor(
        async () => {
          const stored = await evidence(lostWake, first.taskId);
          expect(stored.chapterEvents.filter((event) => event.kind === "review.report_created")).toHaveLength(
            1
          );
          expect(stored.chapterEvents.filter((event) => event.kind === "review.auto_failed")).toHaveLength(0);
          expect(stored.usage).toHaveLength(1);
        },
        { timeout: 10_000, interval: 25 }
      );
      expect(first.gateway.calls).toBe(1);
    } finally {
      await Promise.all([running.close(), first.service.close()]);
    }

    // 没有活跃 coordinator 时提交事实，随后新实例从 PG 的起点重新扫描。
    const afterCrash = await seedReviewer();
    target = afterCrash.autoReviewRequestId;
    const restartedHarness = createHarness();
    const restarted = createAutoReviewCoordinator({
      scanSource: scanSourceFromTransaction(targeted),
      reviewerService: restartedHarness.service,
      onDiagnostic: (event) => diagnostics.push(event)
    });
    try {
      restarted.start();
      await vi.waitFor(
        async () => {
          const stored = await evidence(afterCrash, restartedHarness.taskId);
          expect(stored.chapterEvents.filter((event) => event.kind === "review.report_created")).toHaveLength(
            1
          );
          expect(stored.chapterEvents.filter((event) => event.kind === "review.auto_failed")).toHaveLength(0);
          expect(stored.usage).toHaveLength(1);
        },
        { timeout: 10_000, interval: 25 }
      );
      expect(restartedHarness.gateway.calls).toBe(1);
      expect(diagnostics).toEqual([]);
    } finally {
      await Promise.all([restarted.close(), restartedHarness.service.close()]);
    }
  });

  it.skipIf(process.env["NM_COORDINATOR_CHILD_SEED"] === undefined)(
    "跨进程 Coordinator 子入口",
    async () => {
      const raw = process.env["NM_COORDINATOR_CHILD_SEED"];
      if (raw === undefined) throw new Error("缺少 Coordinator 子进程 fixture");
      const seed = JSON.parse(raw) as ReviewerSeed;
      const harness = createHarness();
      const diagnostics: unknown[] = [];
      const coordinator = createAutoReviewCoordinator({
        scanSource: scanOnlyRequest(seed.autoReviewRequestId),
        reviewerService: harness.service,
        onDiagnostic: (event) => diagnostics.push(event)
      });
      try {
        coordinator.start();
        await vi.waitFor(
          () => {
            expect(diagnostics).toContainEqual(
              expect.objectContaining({
                event: "auto_review.dispatch_failed",
                code: "request.idempotency_in_progress"
              })
            );
          },
          { timeout: 15_000, interval: 25 }
        );
        expect(diagnostics).toHaveLength(1);
        expect(harness.gateway.calls).toBe(0);
      } finally {
        await Promise.all([coordinator.close(), harness.service.close()]);
      }
    },
    20_000
  );

  it("独立 Node 进程的 Coordinator 扫描同一请求时只产生一条审核链", async () => {
    const seed = await seedReviewer();
    let release = (): void => undefined;
    let providerStarted = false;
    const providerWait = new Promise<void>((resolve) => {
      release = resolve;
    });
    const harness = createHarness({
      afterCall: async () => {
        providerStarted = true;
        await providerWait;
      }
    });
    const diagnostics: unknown[] = [];
    const coordinator = createAutoReviewCoordinator({
      scanSource: scanOnlyRequest(seed.autoReviewRequestId),
      reviewerService: harness.service,
      onDiagnostic: (event) => diagnostics.push(event)
    });
    try {
      coordinator.start();
      await vi.waitFor(
        () => {
          expect(providerStarted).toBe(true);
        },
        { timeout: 10_000, interval: 25 }
      );
      await execFileAsync(
        process.execPath,
        [
          "node_modules/vitest/vitest.mjs",
          "run",
          "--config",
          "vitest.db.config.ts",
          "tests/db-integration/reviewer-service.test.ts",
          "-t",
          "跨进程 Coordinator 子入口"
        ],
        { env: { ...process.env, NM_COORDINATOR_CHILD_SEED: JSON.stringify(seed) }, timeout: 30_000 }
      );
      expect(harness.gateway.calls).toBe(1);
      release();
      await vi.waitFor(
        async () => {
          const stored = await evidence(seed, harness.taskId);
          expect(stored.chapterEvents.filter((event) => event.kind === "review.report_created")).toHaveLength(
            1
          );
          expect(stored.usage).toHaveLength(1);
          expect(stored.taskEvents.filter((event) => event.kind === "agent.task_completed")).toHaveLength(1);
          expect(stored.chapter?.status).toBe("USER_REVIEW");
        },
        { timeout: 10_000, interval: 25 }
      );
      expect(diagnostics).toEqual([]);
    } finally {
      release();
      await Promise.all([coordinator.close(), harness.service.close()]);
    }
  }, 60_000);

  it.skipIf(process.env["NM_REVIEWER_CHILD_SEED"] === undefined)("跨进程子进程入口", async () => {
    const raw = process.env["NM_REVIEWER_CHILD_SEED"];
    if (raw === undefined) throw new Error("缺少子进程 fixture");
    const seed = JSON.parse(raw) as ReviewerSeed;
    const child = createHarness();
    try {
      await expect(
        child.service.review(
          seed.ctx,
          requestContext(),
          command(seed),
          commandContext(seed.autoReviewRequestId)
        )
      ).rejects.toMatchObject({ code: "request.idempotency_in_progress" });
      expect(child.gateway.calls).toBe(0);
    } finally {
      await child.service.close();
    }
  });

  it("跨 Node 进程并发 dispatch 仍由同一 PG 幂等 claim 拒绝第二次 provider", async () => {
    const seed = await seedReviewer();
    let enter = (): void => undefined;
    let release = (): void => undefined;
    const entered = new Promise<void>((resolve) => {
      enter = resolve;
    });
    const wait = new Promise<void>((resolve) => {
      release = resolve;
    });
    const first = createHarness({
      afterCall: async () => {
        enter();
        await wait;
      }
    });
    const pending = first.service.review(
      seed.ctx,
      requestContext(),
      command(seed),
      commandContext(seed.autoReviewRequestId)
    );
    try {
      await entered;
      await execFileAsync(
        process.execPath,
        [
          "node_modules/vitest/vitest.mjs",
          "run",
          "--config",
          "vitest.db.config.ts",
          "tests/db-integration/reviewer-service.test.ts",
          "-t",
          "跨进程子进程入口"
        ],
        { env: { ...process.env, NM_REVIEWER_CHILD_SEED: JSON.stringify(seed) }, timeout: 30_000 }
      );
      release();
      const completed = await pending;
      expect(completed.replayed).toBe(false);
      const stored = await evidence(seed, first.taskId);
      expect(first.gateway.calls).toBe(1);
      expect(stored.usage).toHaveLength(1);
      expect(stored.chapterEvents.filter((event) => event.kind === "review.report_created")).toHaveLength(1);
    } finally {
      release();
      await pending.catch(() => undefined);
      await first.service.close();
    }
  }, 40_000);

  it("auto_failed 写入瞬时失败回滚 final CAS，重试后仅有一条终态且不重复 provider", async () => {
    const seed = await seedReviewer();
    let failuresInjected = 0;
    const injected: WithTenantTransaction = (ctx, fn, options) =>
      withTenantTransaction(
        ctx,
        (db) =>
          fn({
            ...db,
            eventStore: {
              append: (event) => {
                if (event.kind === "review.auto_failed" && failuresInjected === 0) {
                  failuresInjected += 1;
                  return Promise.reject(new Error("injected auto failure event"));
                }
                return db.eventStore.append(event);
              },
              list: db.eventStore.list.bind(db.eventStore),
              findAutoReviewEventById: db.eventStore.findAutoReviewEventById.bind(db.eventStore),
              listAutoReviewSettlements: db.eventStore.listAutoReviewSettlements.bind(db.eventStore)
            }
          }),
        options
      );
    const harness = createHarness({ withTransaction: injected, rawContent: "{invalid-json" });
    const key = commandContext(seed.autoReviewRequestId);
    try {
      await expect(
        harness.service.review(seed.ctx, requestContext(), command(seed), key)
      ).rejects.toMatchObject({
        code: "llm.gateway_circuit_tripped"
      });
      const replay = await harness.service.review(seed.ctx, requestContext(), command(seed), key);
      expect(replay).toMatchObject({ replayed: true, responseStatus: 503 });
      const stored = await evidence(seed, harness.taskId);
      expect(failuresInjected).toBe(1);
      expect(harness.gateway.calls).toBe(1);
      expect(stored.usage).toHaveLength(1);
      expect(stored.chapter).toMatchObject({ status: "REVIEWING", revision: seed.chapterRevision });
      expect(stored.chapterEvents.filter((event) => event.kind === "review.auto_failed")).toHaveLength(1);
      expect(stored.taskEvents.filter((event) => event.kind === "agent.task_failed")).toHaveLength(1);
      expect(
        (await createDecisionService().getChapterDetail(seed.ctx, seed.chapterId)).autoReview
      ).toMatchObject({
        status: "failed",
        task_id: harness.taskId,
        error_code: "llm.gateway_circuit_tripped"
      });
    } finally {
      await harness.service.close();
    }
  });

  it("最新审核请求损坏时详情 fail closed，GET 不创建任务或事件", async () => {
    const seed = await seedReviewer();
    await withTenantTransaction(seed.ctx, (db) =>
      db.eventStore.append({
        tenantId: seed.ctx.tenantId,
        projectId: seed.projectId,
        kind: "review.auto_requested",
        actorType: "system",
        entityRef: { kind: "chapter", id: seed.chapterId },
        payload: { chapter_id: seed.chapterId, unexpected: "corrupt" }
      })
    );
    const counts = async () => client.system<{ events: number; operations: number }[]>`
      select (select count(*)::int from event_store where tenant_id = ${seed.ctx.tenantId}) as events,
             (select count(*)::int from idempotency_keys where tenant_id = ${seed.ctx.tenantId}) as operations
    `;
    const before = await counts();
    await expect(createDecisionService().getChapterDetail(seed.ctx, seed.chapterId)).rejects.toMatchObject({
      code: "system.unknown"
    });
    expect(await counts()).toEqual(before);
  });

  it("真实 HTTP 路由连接 PostgreSQL：GET 只投影，错 key/跨租户拒绝，合法请求和重放只调用一次", async () => {
    const seed = await seedReviewer();
    const outsider = await seedReviewer();
    const harness = createHarness();
    const unexpected = (): Promise<never> => Promise.reject(new Error("未预期调用"));
    const app = new Hono<AppEnv>();
    app.use("*", async (c, next) => {
      c.set("tenantContext", c.req.header("x-fixture-tenant") === "other" ? outsider.ctx : seed.ctx);
      c.set("requestContext", requestContext());
      c.set("logger", rootLogger);
      await next();
    });
    app.route(
      "/chapters",
      createChapterRoutes({
        chapterService: createDecisionService(),
        reviewerService: harness.service,
        writerGenerationService: { startGeneration: unexpected, close: () => Promise.resolve() },
        projectService: {
          createProject: unexpected,
          listProjects: unexpected,
          getProject: unexpected,
          patchProject: unexpected,
          deleteProject: unexpected
        },
        ruleService: { createRule: unexpected, listRules: unexpected, patchRule: unexpected },
        outlineService: createUnexpectedOutlineService()
      })
    );
    app.onError(onError);
    const url = `/chapters/${seed.chapterId}`;
    const body = JSON.stringify({
      auto_review_request_id: seed.autoReviewRequestId,
      chapter_revision: seed.chapterRevision,
      git_ref: seed.gitRef,
      round: "textual"
    });
    const post = (key: string, tenant = "") =>
      app.request(`${url}/review`, {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": key, "x-fixture-tenant": tenant },
        body
      });
    const counts = () => client.system<{ events: number; operations: number }[]>`
      select (select count(*)::int from event_store where tenant_id = ${seed.ctx.tenantId}) as events,
             (select count(*)::int from idempotency_keys where tenant_id = ${seed.ctx.tenantId}) as operations
    `;
    try {
      const before = await counts();
      const detail = await app.request(url);
      expect(detail.status).toBe(200);
      expect(await detail.json()).toMatchObject({
        data: {
          auto_review: {
            status: "queued",
            request_id: seed.autoReviewRequestId,
            source: "writer_generated"
          }
        }
      });
      expect(await counts()).toEqual(before);
      expect(harness.gateway.calls).toBe(0);
      const wrongKey = await post(autoReviewIdempotencyKey(createUuidV7()));
      expect(wrongKey.status).toBe(404);
      expect(await wrongKey.json()).toMatchObject({ error_code: "review.auto_request_not_found" });
      expect((await post(autoReviewIdempotencyKey(seed.autoReviewRequestId), "other")).status).toBe(404);
      expect(harness.gateway.calls).toBe(0);
      const accepted = await post(autoReviewIdempotencyKey(seed.autoReviewRequestId));
      expect(accepted.status).toBe(200);
      const firstBody: unknown = await accepted.json();
      if (typeof firstBody !== "object" || firstBody === null || !("data" in firstBody)) {
        throw new Error("审核响应缺少 data");
      }
      const replay = await post(autoReviewIdempotencyKey(seed.autoReviewRequestId));
      expect(replay.status).toBe(200);
      expect(await replay.json()).toMatchObject({ data: firstBody.data });
      expect(harness.gateway.calls).toBe(1);
      const after = await app.request(url);
      expect(await after.json()).toMatchObject({
        data: { status: "USER_REVIEW", latest_review: { id: harness.reportId } }
      });
    } finally {
      await harness.service.close();
    }
  });

  it("只读章节详情按 queued/running/retrying/failed 投影同一 durable request", async () => {
    const seed = await seedReviewer();
    const chapterService = createDecisionService();
    const key = autoReviewIdempotencyKey(seed.autoReviewRequestId);
    const base = { request_id: seed.autoReviewRequestId, source: "writer_generated" };
    const taskId = createUuidV7();
    const reportId = createUuidV7();
    const input = {
      requestId: seed.autoReviewRequestId,
      chapterId: seed.chapterId,
      chapterRevision: seed.chapterRevision,
      gitRef: seed.gitRef,
      round: "textual" as const,
      idempotencyKey: key
    };
    const readWire = async () =>
      chapterDetailToResource(await chapterService.getChapterDetail(seed.ctx, seed.chapterId));
    expect((await readWire()).auto_review).toEqual({ ...base, status: "queued" });
    const resolved = await withTenantTransaction(seed.ctx, (db) =>
      resolveAutoReviewRequest(seed.ctx, db, input)
    );
    const begin = () =>
      withTenantTransaction(seed.ctx, (db) =>
        db.idempotency.begin({
          tenantId: seed.ctx.tenantId,
          userId: seed.ctx.userId,
          operationType: "chapter.review",
          idempotencyKey: key,
          requestHash: resolved.requestHash,
          operationContext: {
            v: 2,
            auto_review_request_id: seed.autoReviewRequestId,
            task_id: taskId,
            report_id: reportId,
            chapter_id: seed.chapterId
          },
          expiresAt: new Date(Date.now() + 60_000)
        })
      );
    const started = await begin();
    if (started.kind !== "started") throw new Error("首次审核幂等记录应启动");
    expect((await readWire()).auto_review).toEqual({ ...base, status: "running", task_id: taskId });
    await withTenantTransaction(seed.ctx, (db) =>
      db.idempotency.markFailedRetryable({
        id: started.record.id,
        responseStatus: 500,
        responseBody: { error_code: "system.unknown", params: {} },
        errorCode: "system.unknown"
      })
    );
    expect((await readWire()).auto_review).toEqual({ ...base, status: "retrying", task_id: taskId });
    const reclaimed = await begin();
    if (reclaimed.kind !== "started") throw new Error("retryable 审核应复用任务身份");
    expect(reclaimed.record.operationContext).toMatchObject({ task_id: taskId, report_id: reportId });
    await withTenantTransaction(seed.ctx, async (db) => {
      await db.idempotency.markFailedFinal({
        id: reclaimed.record.id,
        responseStatus: 503,
        responseBody: {
          error_code: "llm.gateway_circuit_tripped",
          params: { gateway_error_code: "llm.budget_exceeded" }
        },
        errorCode: "llm.gateway_circuit_tripped"
      });
      await db.eventStore.append({
        tenantId: seed.ctx.tenantId,
        projectId: seed.projectId,
        kind: "review.auto_failed",
        actorType: "reviewer",
        actorId: seed.ctx.userId,
        entityRef: { kind: "chapter", id: seed.chapterId },
        causeEventId: seed.autoReviewRequestId,
        gitRef: seed.gitRef,
        payload: {
          auto_review_request_id: seed.autoReviewRequestId,
          task_id: taskId,
          chapter_id: seed.chapterId,
          error_code: "llm.gateway_circuit_tripped",
          params: { gateway_error_code: "llm.budget_exceeded" }
        }
      });
    });
    const before = await client.system<{ events: number; operations: number }[]>`
      select (select count(*)::int from event_store where tenant_id = ${seed.ctx.tenantId}) as events,
             (select count(*)::int from idempotency_keys where tenant_id = ${seed.ctx.tenantId}) as operations
    `;
    expect((await readWire()).auto_review).toEqual({
      ...base,
      status: "failed",
      task_id: taskId,
      error_code: "llm.gateway_circuit_tripped",
      params: { gateway_error_code: "llm.budget_exceeded" }
    });
    const after = await client.system<{ events: number; operations: number }[]>`
      select (select count(*)::int from event_store where tenant_id = ${seed.ctx.tenantId}) as events,
             (select count(*)::int from idempotency_keys where tenant_id = ${seed.ctx.tenantId}) as operations
    `;
    expect(after).toEqual(before);
    await client.system`
      update idempotency_keys set error_code = 'system.unknown'
      where tenant_id = ${seed.ctx.tenantId} and idempotency_key = ${key}
    `;
    await expect(chapterService.getChapterDetail(seed.ctx, seed.chapterId)).rejects.toMatchObject({
      code: "system.unknown"
    });
  });

  it("已完成审核的章节以报告为权威并省略自动审核投影", async () => {
    const seed = await seedReviewer();
    const harness = createHarness();
    try {
      await harness.service.review(
        seed.ctx,
        requestContext(),
        command(seed),
        commandContext(seed.autoReviewRequestId)
      );
      const detail = await createDecisionService().getChapterDetail(seed.ctx, seed.chapterId);
      const wire = chapterDetailToResource(detail);
      expect(wire.status).toBe("USER_REVIEW");
      expect(wire.auto_review).toBeUndefined();
      expect(wire.latest_review).toMatchObject({
        id: harness.reportId,
        reviewed_rule_id: seed.ruleId,
        reviewed_rule_revision: 1,
        reviewed_author_intent_ids: [seed.intentId]
      });
    } finally {
      await harness.service.close();
    }
  });

  it("空正文走显式可审核输入并生成可决策报告，不冻结 system.unknown", async () => {
    const seed = await seedReviewer();
    const harness = createHarness({
      gitFiles: [
        {
          repoPath: `repos/${seed.projectId}`,
          path: "chapters/v01/ch001.md",
          ref: seed.gitRef,
          content: " \r\n\t "
        }
      ],
      output: () => ({
        conclusion: "must_revise",
        overall_recommendation: "rewrite_chapter",
        issues: []
      })
    });

    try {
      const key = commandContext(seed.autoReviewRequestId);
      const outcome = await harness.service.review(seed.ctx, requestContext(), command(seed), key);

      expect(outcome.replayed).toBe(false);
      if (outcome.replayed) throw new Error("空正文首次审核不应 replay");
      expect(outcome.result).toMatchObject({ conclusion: "must_revise", issues: [] });
      expect(harness.gateway.messages.at(-1)?.content).toContain("body_status=empty");
      const stored = await evidence(seed, harness.taskId);
      expect(stored.chapter).toMatchObject({ status: "USER_REVIEW", revision: 8 });
      expect(stored.report).toMatchObject({ conclusion: "must_revise", issues: [] });
      expect(stored.taskEvents.map((event) => event.kind)).toEqual(
        expect.arrayContaining(["agent.task_started", "llm.stream_completed", "agent.task_completed"])
      );
    } finally {
      await harness.service.close();
    }
  });

  it("空正文的 pass/continue provider 输出由服务端拒绝，不信任 prompt 自律", async () => {
    const seed = await seedReviewer();
    const harness = createHarness({
      gitFiles: [
        {
          repoPath: `repos/${seed.projectId}`,
          path: "chapters/v01/ch001.md",
          ref: seed.gitRef,
          content: " \r\n\t "
        }
      ],
      output: () => ({ conclusion: "pass", overall_recommendation: "continue", issues: [] })
    });

    try {
      await expect(
        harness.service.review(
          seed.ctx,
          requestContext(),
          command(seed),
          commandContext(seed.autoReviewRequestId)
        )
      ).rejects.toMatchObject({
        code: "llm.gateway_circuit_tripped",
        params: { gateway_error_code: "llm.schema_validation_failed" },
        idempotencyFinal: true
      });
      const stored = await evidence(seed, harness.taskId);
      expect(stored.chapter).toMatchObject({ status: "REVIEWING", revision: 7 });
      expect(stored.report).toBeNull();
      expect(harness.gateway.calls).toBe(1);
    } finally {
      await harness.service.close();
    }
  });

  it("500k 合法正文跨多次预算切片完整覆盖后合并报告与 usage", async () => {
    const seed = await seedReviewer();
    const body = "长".repeat(500_000);
    const harness = createHarness({
      inputBudgetTokens: 16_000,
      gitFiles: [
        {
          repoPath: `repos/${seed.projectId}`,
          path: "chapters/v01/ch001.md",
          ref: seed.gitRef,
          content: body
        }
      ],
      output: (chapterId, callNo) => ({
        conclusion: "pass",
        overall_recommendation: "continue",
        issues: [
          {
            dimension: "style",
            severity: "normal",
            summary: `切片 ${String(callNo)} 的局部风格记录。`,
            evidence_refs: [{ kind: "chapter_paragraph", chapter_id: chapterId, paragraph_range: [1, 1] }],
            reasoning_summary: "仅依据本次可见的同一长段落片段。",
            suggestion: "保持当前处理。",
            blocks_next_chapter: false
          }
        ]
      })
    });

    try {
      const key = commandContext(seed.autoReviewRequestId);
      const outcome = await harness.service.review(seed.ctx, requestContext(), command(seed), key);

      expect(outcome.replayed).toBe(false);
      if (outcome.replayed) throw new Error("超预算正文首次审核不应 replay");
      expect(harness.gateway.calls).toBeGreaterThan(1);
      const scopes = harness.gateway.messageBatches.map((messages) => {
        const current = messages.find((message) => message.content.includes(`chapter_id=${seed.chapterId}`));
        const match = current?.content.match(/\[chars (\d+)-(\d+)\]/u);
        if (match?.[1] === undefined || match[2] === undefined) {
          throw new Error("Reviewer 长段落切片缺少字符范围");
        }
        return { start: Number(match[1]), end: Number(match[2]) };
      });
      expect(scopes[0]?.start).toBe(1);
      for (let index = 1; index < scopes.length; index += 1) {
        expect(scopes[index]?.start).toBe((scopes[index - 1]?.end ?? 0) + 1);
      }
      expect(scopes.at(-1)?.end).toBe(body.length);
      expect(harness.gitReads).toHaveLength(harness.gateway.calls);
      expect(harness.gitReads.every((read) => read.ref === seed.gitRef)).toBe(true);

      const stored = await evidence(seed, harness.taskId);
      expect(stored.chapter).toMatchObject({ status: "USER_REVIEW", revision: 8 });
      expect(stored.report?.issues).toHaveLength(harness.gateway.calls);
      expect(stored.usage).toHaveLength(harness.gateway.calls);
      expect(stored.taskEvents.find((event) => event.kind === "llm.stream_completed")?.payload).toMatchObject(
        {
          total_chunks: harness.gateway.calls,
          usage_event_ids: stored.usage.map((row) => row.id)
        }
      );
      const ttl = await client.system<{ ttl_seconds: number }[]>`
        select extract(epoch from (expires_at - created_at))::double precision as ttl_seconds
        from idempotency_keys
        where tenant_id = ${seed.ctx.tenantId} and idempotency_key = ${key.idempotencyKey}
      `;
      expect(ttl[0]?.ttl_seconds).toBeGreaterThanOrEqual(3_599);
    } finally {
      await harness.service.close();
    }
  });

  it.each([
    ["pass", "pass"],
    ["proceed_with_issues", "pass"],
    ["must_revise", "needs_revision"],
    ["must_rollback", "blocked"]
  ] as const)("合法结论 %s 只推进到 USER_REVIEW，wire 映射为 %s", async (conclusion, wire) => {
    const seed = await seedReviewer();
    const harness = createHarness({ output: (chapterId) => validOutput(chapterId, conclusion) });
    try {
      const rc = requestContext();
      const outcome = await harness.service.review(
        seed.ctx,
        rc,
        command(seed),
        commandContext(seed.autoReviewRequestId)
      );
      expect(outcome.replayed).toBe(false);
      if (outcome.replayed) throw new Error("首次审核不应返回 replay");
      expect(outcome.result.conclusion).toBe(conclusion);
      expect(ReviewReportSummarySchema.parse(reviewReportRecordToSummary(outcome.result)).conclusion).toBe(
        wire
      );

      const stored = await evidence(seed, harness.taskId, rc.traceId);
      expect(stored.chapter).toMatchObject({ status: "USER_REVIEW", revision: 8, gitRef: GIT_REF });
      expect(stored.report).toMatchObject({
        id: harness.reportId,
        conclusion,
        reviewedChapterRevision: 7,
        reviewedGitRef: GIT_REF,
        reviewedRuleId: seed.ruleId,
        reviewedRuleRevision: 1,
        reviewedAuthorIntentIds: [seed.intentId],
        crossChapterSignals: []
      });
      expect(stored.report?.issues).toHaveLength(3);
      expect(stored.report?.issues.map((issue) => issue.dimension)).toEqual([
        "style",
        "character_behavior",
        "consistency_textual"
      ]);
      expect(
        stored.report?.issues.every((issue) => issue.layer === "textual" && issue.round === "textual")
      ).toBe(true);
      expect(stored.usage).toHaveLength(1);
      expect(
        stored.taskEvents.toSorted((a, b) => a.streamRevision - b.streamRevision).map((e) => e.kind)
      ).toEqual(["agent.task_started", "llm.stream_completed", "agent.task_completed"]);
      expect(
        stored.chapterEvents
          .filter((event) => ["review.report_created", "chapter.status_changed"].includes(event.kind))
          .toSorted((a, b) => a.streamRevision - b.streamRevision)
          .map((event) => event.kind)
      ).toEqual(["review.report_created", "chapter.status_changed"]);
      expect(stored.traceEvents).toHaveLength(5);
      expect(stored.traceEvents.every((event) => event.actorType === "reviewer")).toBe(true);
      expect(stored.traceEvents.every((event) => event.actorId === seed.ctx.userId)).toBe(true);
      expect(stored.traceEvents.some((event) => event.kind === "review.completed")).toBe(false);
      const started = stored.traceEvents.find((event) => event.kind === "agent.task_started");
      const completed = stored.traceEvents.find((event) => event.kind === "agent.task_completed");
      const llm = stored.traceEvents.find((event) => event.kind === "llm.stream_completed");
      const reportCreated = stored.traceEvents.find((event) => event.kind === "review.report_created");
      const statusChanged = stored.traceEvents.find((event) => event.kind === "chapter.status_changed");
      expect(started?.payload).toEqual({
        task_id: harness.taskId,
        agent_type: "reviewer",
        task_kind: "chapter_review",
        source_snapshot: {
          auto_review_request_id: seed.autoReviewRequestId,
          chapter_id: seed.chapterId,
          chapter_revision: 7,
          git_ref: GIT_REF,
          rule_id: seed.ruleId,
          rule_revision: 1,
          author_intent_ids: [seed.intentId],
          recent_chapters: []
        }
      });
      expect(started?.kindVersion).toBe(3);
      expect(started?.causeEventId).toBe(seed.autoReviewRequestId);
      expect(completed?.payload).toMatchObject({ task_id: harness.taskId });
      expect(llm?.payload).toMatchObject({
        task_id: harness.taskId,
        final_call_id: stored.usage[0]?.callId,
        usage_event_ids: [stored.usage[0]?.id],
        completion_status: "succeeded"
      });
      expect(reportCreated?.payload).toEqual({
        auto_review_request_id: seed.autoReviewRequestId,
        task_id: harness.taskId,
        report_id: harness.reportId,
        chapter_id: seed.chapterId,
        reviewed_chapter_revision: 7,
        reviewed_git_ref: GIT_REF,
        reviewed_rule_id: seed.ruleId,
        reviewed_rule_revision: 1,
        reviewed_author_intent_ids: [seed.intentId],
        round: "textual",
        textual_issue_count: 3,
        structural_issue_count: 0,
        blocking_issue_count: conclusion === "must_revise" || conclusion === "must_rollback" ? 1 : 0,
        conclusion
      });
      expect(reportCreated?.kindVersion).toBe(3);
      expect(reportCreated?.causeEventId).toBe(seed.autoReviewRequestId);
      expect(statusChanged?.payload).toEqual({
        from_status: "REVIEWING",
        to_status: "USER_REVIEW",
        task_id: harness.taskId,
        before_revision: 7,
        after_revision: 8
      });
      expect(harness.gateway.calls).toBe(1);
    } finally {
      await harness.service.close();
    }
  });

  it("真实 Context Source 按各自 git ref 读取最近三章，并按正文顺序交给 Gateway", async () => {
    const seed = await seedReviewerWithRecentChapters();
    const evidenceChapter = seed.recentChapters[1];
    if (evidenceChapter === undefined) throw new Error("最近章节 fixture 缺少第二章");
    const harness = createHarness({
      gitFiles: seed.gitFiles,
      output: (chapterId) => {
        const output = validOutput(chapterId);
        return {
          ...output,
          issues: output.issues.map((issue, index) =>
            index === 0
              ? {
                  ...issue,
                  evidence_refs: [
                    {
                      kind: "chapter_paragraph",
                      chapter_id: evidenceChapter.id,
                      paragraph_range: [1, 2]
                    }
                  ]
                }
              : issue
          )
        };
      }
    });

    try {
      const outcome = await harness.service.review(
        seed.ctx,
        requestContext(),
        command(seed),
        commandContext(seed.autoReviewRequestId)
      );
      expect(outcome.replayed).toBe(false);
      const expectedGitReads: readonly GitRead[] = [
        {
          repoPath: `repos/${seed.projectId}`,
          path: "chapters/v01/ch005.md",
          ref: seed.gitRef
        },
        ...seed.recentChapters
          .toSorted((left, right) => right.chapterNumber - left.chapterNumber)
          .map((chapter): GitRead => ({
            repoPath: `repos/${seed.projectId}`,
            path: `chapters/v01/ch${String(chapter.chapterNumber).padStart(3, "0")}.md`,
            ref: chapter.gitRef
          }))
      ];
      expect(harness.gitReads).toHaveLength(expectedGitReads.length);
      expect(harness.gitReads).toEqual(expect.arrayContaining([...expectedGitReads]));

      expect(harness.gateway.messages.map((message) => message.role)).toEqual([
        "system",
        "user",
        "user",
        "user"
      ]);
      expect(harness.gateway.messages[1]?.content).toContain("保留钟声悬念");
      const recentMessage = harness.gateway.messages[2];
      const currentMessage = harness.gateway.messages[3];
      if (recentMessage === undefined || currentMessage === undefined) {
        throw new Error("Reviewer Gateway 缺少最近章节或当前章消息");
      }
      const recentOffsets = seed.recentChapters.map((chapter) => {
        const paragraphs = chapter.body.split("\n\n");
        const first = paragraphs[0];
        const second = paragraphs[1];
        if (first === undefined || second === undefined) {
          throw new Error(`最近第 ${String(chapter.chapterNumber)} 章 fixture 段落不完整`);
        }
        const firstOffset = recentMessage.content.indexOf(`[P1] ${first}`);
        const secondOffset = recentMessage.content.indexOf(`[P2] ${second}`);
        expect(firstOffset).toBeGreaterThanOrEqual(0);
        expect(secondOffset).toBeGreaterThan(firstOffset);
        return firstOffset;
      });
      expect(recentOffsets.every((offset) => offset >= 0)).toBe(true);
      expect(recentOffsets).toEqual(recentOffsets.toSorted((left, right) => left - right));
      expect(recentMessage.content).not.toContain("雨停了。");
      const currentOffsets = ["雨停了。", "她推开旧宅的门。", "钟声从地下传来。"].map((paragraph) =>
        currentMessage.content.indexOf(paragraph)
      );
      expect(currentOffsets.every((offset) => offset >= 0)).toBe(true);
      expect(currentOffsets).toEqual(currentOffsets.toSorted((left, right) => left - right));
      expect(
        seed.recentChapters.every(
          (chapter) => !currentMessage.content.includes(chapter.body.split("\n")[0] ?? "")
        )
      ).toBe(true);

      const stored = await evidence(seed, harness.taskId);
      expect(stored.chapter).toMatchObject({ status: "USER_REVIEW", revision: 8 });
      expect(stored.report?.issues[0]?.evidence_refs).toEqual([
        {
          kind: "chapter_paragraph",
          chapter_id: evidenceChapter.id,
          paragraph_range: [1, 2]
        }
      ]);
    } finally {
      await harness.service.close();
    }
  });

  it("continuation 期间最近章重新发布仍复用 task_started 冻结的旧 refs", async () => {
    const seed = await seedReviewerWithRecentChapters();
    const changed = seed.recentChapters.at(-1);
    if (changed === undefined) throw new Error("最近章节 fixture 为空");
    const replacementRef = "d".repeat(40);
    const longBody = "长".repeat(200_000);
    const harness = createHarness({
      inputBudgetTokens: 16_000,
      gitFiles: seed.gitFiles.map((file) =>
        file.ref === seed.gitRef ? { ...file, content: longBody } : file
      ),
      output: (chapterId, callNo) => ({
        conclusion: "pass",
        overall_recommendation: "continue",
        issues: [
          {
            dimension: "style",
            severity: "normal",
            summary: `冻结切片 ${String(callNo)}。`,
            evidence_refs: [{ kind: "chapter_paragraph", chapter_id: chapterId, paragraph_range: [1, 1] }],
            reasoning_summary: "只引用当前可见长段落。",
            suggestion: "保持当前处理。",
            blocks_next_chapter: false
          }
        ]
      }),
      afterCall: async (callNo) => {
        if (callNo !== 1) return;
        await client.system`
          update chapters
          set git_ref = ${replacementRef}, revision = revision + 1, updated_at = now()
          where id = ${changed.id}
        `;
      }
    });

    try {
      await expect(
        harness.service.review(
          seed.ctx,
          requestContext(),
          command(seed),
          commandContext(seed.autoReviewRequestId)
        )
      ).resolves.toMatchObject({ replayed: false });
      expect(harness.gateway.calls).toBeGreaterThan(1);
      const changedPath = `chapters/v01/ch${String(changed.chapterNumber).padStart(3, "0")}.md`;
      const changedReads = harness.gitReads.filter((read) => read.path === changedPath);
      expect(changedReads).toHaveLength(harness.gateway.calls);
      expect(changedReads.every((read) => read.ref === changed.gitRef)).toBe(true);
      expect(changedReads.some((read) => read.ref === replacementRef)).toBe(false);

      const stored = await evidence(seed, harness.taskId);
      const started = stored.taskEvents.find((event) => event.kind === "agent.task_started");
      expect(started).toMatchObject({
        kindVersion: 3,
        causeEventId: seed.autoReviewRequestId,
        payload: {
          source_snapshot: {
            auto_review_request_id: seed.autoReviewRequestId,
            chapter_id: seed.chapterId,
            chapter_revision: seed.chapterRevision,
            git_ref: seed.gitRef,
            rule_id: seed.ruleId,
            rule_revision: 1,
            author_intent_ids: [seed.intentId],
            recent_chapters: seed.recentChapters
              .toSorted((left, right) => right.chapterNumber - left.chapterNumber)
              .map((chapter) => ({ chapter_id: chapter.id, git_ref: chapter.gitRef }))
          }
        }
      });
    } finally {
      await harness.service.close();
    }
  });

  it("failed_retryable reclaim 在最近章更新后仍复用首次 durable source snapshot", async () => {
    const seed = await seedReviewerWithRecentChapters();
    const changed = seed.recentChapters.at(-1);
    if (changed === undefined) throw new Error("最近章节 fixture 为空");
    const replacementRef = "e".repeat(40);
    let serviceTransactions = 0;
    const injected: WithTenantTransaction = (ctx, fn, options) => {
      serviceTransactions += 1;
      if (serviceTransactions === 3) return Promise.reject(new Error("injected first final failure"));
      return withTenantTransaction(ctx, fn, options);
    };
    const harness = createHarness({ withTransaction: injected, gitFiles: seed.gitFiles });
    const key = commandContext(seed.autoReviewRequestId);

    try {
      await expect(
        harness.service.review(seed.ctx, requestContext(), command(seed), key)
      ).rejects.toMatchObject({ code: "system.unknown", idempotencyFinal: false });
      await client.system`
        update chapters
        set git_ref = ${replacementRef}, revision = revision + 1, updated_at = now()
        where id = ${changed.id}
      `;

      await expect(
        harness.service.review(seed.ctx, requestContext(), command(seed), key)
      ).resolves.toMatchObject({ replayed: false });
      const changedPath = `chapters/v01/ch${String(changed.chapterNumber).padStart(3, "0")}.md`;
      const changedReads = harness.gitReads.filter((read) => read.path === changedPath);
      expect(changedReads).toHaveLength(2);
      expect(changedReads.every((read) => read.ref === changed.gitRef)).toBe(true);
      expect(harness.gateway.calls).toBe(2);
    } finally {
      await harness.service.close();
    }
  });

  it("最近章 paragraph evidence 越界时 fail closed，且不写报告或成功状态", async () => {
    const seed = await seedReviewerWithRecentChapters();
    const evidenceChapter = seed.recentChapters[1];
    if (evidenceChapter === undefined) throw new Error("最近章节 fixture 缺少第二章");
    const harness = createHarness({
      gitFiles: seed.gitFiles,
      output: (chapterId) => {
        const output = validOutput(chapterId);
        return {
          ...output,
          issues: output.issues.map((issue, index) =>
            index === 0
              ? {
                  ...issue,
                  evidence_refs: [
                    {
                      kind: "chapter_paragraph",
                      chapter_id: evidenceChapter.id,
                      paragraph_range: [1, 3]
                    }
                  ]
                }
              : issue
          )
        };
      }
    });

    try {
      await expect(
        harness.service.review(
          seed.ctx,
          requestContext(),
          command(seed),
          commandContext(seed.autoReviewRequestId)
        )
      ).rejects.toMatchObject({
        code: "llm.gateway_circuit_tripped",
        params: { gateway_error_code: "llm.schema_validation_failed" }
      });

      const stored = await evidence(seed, harness.taskId);
      expect(stored.chapter).toMatchObject({ status: "REVIEWING", revision: 7 });
      expect(stored.report).toBeNull();
      expect(stored.usage).toHaveLength(1);
      expect(
        stored.chapterEvents.toSorted((a, b) => a.streamRevision - b.streamRevision).map((e) => e.kind)
      ).toEqual(["chapter.generated", "review.auto_requested", "review.auto_failed"]);
      expect(stored.chapterEvents.find((event) => event.kind === "review.auto_failed")).toMatchObject({
        causeEventId: seed.autoReviewRequestId,
        payload: { auto_review_request_id: seed.autoReviewRequestId, task_id: harness.taskId }
      });
      expect(
        stored.taskEvents.toSorted((a, b) => a.streamRevision - b.streamRevision).map((event) => event.kind)
      ).toEqual(["agent.task_started", "llm.error_occurred", "agent.task_failed"]);
      expect(harness.gateway.calls).toBe(1);
    } finally {
      await harness.service.close();
    }
  });

  it("真实 Reviewer 报告经显式用户决策进入终态，旧审核 revision 不得跨阶段复用", async () => {
    const seed = await seedReviewer();
    const harness = createHarness({
      output: (chapterId) => validOutput(chapterId, "must_rollback")
    });
    const decisionService = createDecisionService();
    const reviewContext = commandContext(seed.autoReviewRequestId);
    const decisionContext = decisionCommandContext();
    const staleDecisionRequest = requestContext();
    const decisionRequest = requestContext();

    try {
      const reviewed = await harness.service.review(seed.ctx, requestContext(), command(seed), reviewContext);
      expect(reviewed.replayed).toBe(false);
      if (reviewed.replayed) throw new Error("首次审核不应 replay");

      const afterReview = await evidence(seed, harness.taskId);
      expect(afterReview.chapter).toMatchObject({
        status: "USER_REVIEW",
        revision: seed.chapterRevision + 1,
        gitRef: seed.gitRef
      });
      expect(afterReview.report).toMatchObject({
        id: reviewed.result.id,
        conclusion: "must_rollback",
        reviewedChapterRevision: seed.chapterRevision,
        reviewedGitRef: seed.gitRef
      });

      const staleDecision = {
        chapterId: seed.chapterId,
        chapterRevision: reviewed.result.reviewedChapterRevision,
        reviewReportId: reviewed.result.id,
        decision: "APPROVED" as const,
        reason: "用户核对后确认通过"
      };
      await expect(
        decisionService.createReviewDecision(
          seed.ctx,
          staleDecisionRequest,
          staleDecision,
          decisionCommandContext()
        )
      ).rejects.toMatchObject({ code: "chapter.revision_conflict" });

      const afterRejectedDecision = await evidence(seed, harness.taskId, staleDecisionRequest.traceId);
      expect(afterRejectedDecision.chapter).toMatchObject({
        status: "USER_REVIEW",
        revision: seed.chapterRevision + 1
      });
      expect(afterRejectedDecision.report).toEqual(afterReview.report);
      expect(afterRejectedDecision.traceEvents).toEqual([]);

      const decisionCommand = {
        ...staleDecision,
        chapterRevision: seed.chapterRevision + 1
      };
      const decided = await decisionService.createReviewDecision(
        seed.ctx,
        decisionRequest,
        decisionCommand,
        decisionContext
      );
      expect(decided.replayed).toBe(false);
      if (decided.replayed) throw new Error("首次用户决策不应 replay");
      expect(decided.result.chapter).toMatchObject({
        status: "APPROVED",
        revision: seed.chapterRevision + 2
      });
      expect(decided.result.latestReview).toMatchObject({
        id: reviewed.result.id,
        conclusion: "must_rollback"
      });

      const reviewReplay = await harness.service.review(
        seed.ctx,
        requestContext(),
        command(seed),
        reviewContext
      );
      expect(reviewReplay).toEqual({
        replayed: true,
        responseStatus: 200,
        responseBody: reviewReportRecordToSummary(reviewed.result)
      });
      const decisionReplay = await decisionService.createReviewDecision(
        seed.ctx,
        requestContext(),
        decisionCommand,
        decisionContext
      );
      expect(decisionReplay).toEqual({
        replayed: true,
        responseStatus: 200,
        responseBody: chapterDetailToResource(decided.result)
      });

      const stored = await evidence(seed, harness.taskId, decisionRequest.traceId);
      expect(stored.chapter).toMatchObject({
        status: "APPROVED",
        revision: seed.chapterRevision + 2,
        gitRef: seed.gitRef
      });
      expect(stored.report).toEqual(afterReview.report);
      expect(stored.usage).toHaveLength(1);
      expect(harness.gateway.calls).toBe(1);
      const reports = await withTenantTransaction(seed.ctx, (db) =>
        db.reviewReports.listReportsByChapter(seed.projectId, seed.chapterId, { limit: 10 })
      );
      expect(reports.items).toHaveLength(1);
      expect(reports.items[0]?.id).toBe(reviewed.result.id);
      expect(
        stored.taskEvents
          .toSorted((left, right) => left.streamRevision - right.streamRevision)
          .map((event) => event.kind)
      ).toEqual(["agent.task_started", "llm.stream_completed", "agent.task_completed"]);

      const allChapterEvents = stored.chapterEvents.toSorted(
        (left, right) => left.streamRevision - right.streamRevision
      );
      expect(allChapterEvents.slice(0, 2).map((event) => event.kind)).toEqual([
        "chapter.generated",
        "review.auto_requested"
      ]);
      expect(allChapterEvents[1]?.causeEventId).toBe(allChapterEvents[0]?.eventId);
      const chapterEvents = allChapterEvents.slice(2);
      expect(chapterEvents.map((event) => event.kind)).toEqual([
        "review.report_created",
        "chapter.status_changed",
        "review.user_decided",
        "chapter.status_changed",
        "chapter.approved"
      ]);
      expect(chapterEvents.slice(0, 2).every((event) => event.actorType === "reviewer")).toBe(true);
      expect(
        chapterEvents
          .slice(2)
          .every((event) => event.actorType === "user" && event.actorId === seed.ctx.userId)
      ).toBe(true);

      const reportCreated = chapterEvents[0];
      const reviewStatusChanged = chapterEvents[1];
      const userDecision = chapterEvents[2];
      const decisionStatusChanged = chapterEvents[3];
      const approved = chapterEvents[4];
      if (
        reportCreated === undefined ||
        reviewStatusChanged === undefined ||
        userDecision === undefined ||
        decisionStatusChanged === undefined ||
        approved === undefined
      ) {
        throw new Error("审核到用户决策的最短事件链缺失");
      }
      expect(reportCreated.payload).toMatchObject({ report_id: reviewed.result.id });
      expect(reviewStatusChanged.payload).toEqual({
        from_status: "REVIEWING",
        to_status: "USER_REVIEW",
        task_id: harness.taskId,
        before_revision: seed.chapterRevision,
        after_revision: seed.chapterRevision + 1
      });
      expect(userDecision.payload).toMatchObject({
        chapter_id: seed.chapterId,
        review_report_id: reviewed.result.id,
        decision: "APPROVED",
        before_chapter_revision: seed.chapterRevision + 1,
        after_chapter_revision: seed.chapterRevision + 2
      });
      expect(decisionStatusChanged).toMatchObject({
        causeEventId: userDecision.eventId,
        payload: {
          from_status: "USER_REVIEW",
          to_status: "APPROVED",
          before_revision: seed.chapterRevision + 1,
          after_revision: seed.chapterRevision + 2
        }
      });
      expect(approved).toMatchObject({
        causeEventId: userDecision.eventId,
        payload: { review_report_id: reviewed.result.id }
      });
      expect(stored.traceEvents.map((event) => event.kind)).toEqual([
        "chapter.approved",
        "chapter.status_changed",
        "review.user_decided"
      ]);
    } finally {
      await harness.service.close();
    }
  });

  it("同 key 成功重放冻结摘要且 provider/报告/用量只发生一次；异参复用冲突", async () => {
    const seed = await seedReviewer();
    const harness = createHarness();
    const key = commandContext(seed.autoReviewRequestId);
    try {
      const first = await harness.service.review(seed.ctx, requestContext(), command(seed), key);
      if (first.replayed) throw new Error("首次审核不应 replay");
      const replay = await harness.service.review(seed.ctx, requestContext(), command(seed), key);
      expect(replay).toEqual({
        replayed: true,
        responseStatus: 200,
        responseBody: reviewReportRecordToSummary(first.result)
      });
      await expect(
        harness.service.review(seed.ctx, requestContext(), command(seed, { gitRef: "f".repeat(40) }), key)
      ).rejects.toMatchObject({ code: "review.auto_request_not_found" });

      const stored = await evidence(seed, harness.taskId);
      expect(harness.gateway.calls).toBe(1);
      expect(stored.usage).toHaveLength(1);
      expect(stored.report?.id).toBe(harness.reportId);
      expect(stored.chapterEvents.filter((event) => event.kind === "review.report_created")).toHaveLength(1);
    } finally {
      await harness.service.close();
    }
  });

  it("revision/ref/status/tenant 快照不符均在 provider 前拒绝且不写报告或用量", async () => {
    const seed = await seedReviewer();
    const outsider = await seedReviewer();
    const harness = createHarness();
    try {
      await expect(
        harness.service.review(
          seed.ctx,
          requestContext(),
          command(seed, { chapterRevision: 6 }),
          commandContext(seed.autoReviewRequestId)
        )
      ).rejects.toMatchObject({ code: "review.auto_request_not_found" });
      await expect(
        harness.service.review(
          seed.ctx,
          requestContext(),
          command(seed, { gitRef: "e".repeat(40) }),
          commandContext(seed.autoReviewRequestId)
        )
      ).rejects.toMatchObject({ code: "review.auto_request_not_found" });
      await expect(
        harness.service.review(
          outsider.ctx,
          requestContext(),
          command(seed),
          commandContext(seed.autoReviewRequestId)
        )
      ).rejects.toMatchObject({ code: "review.auto_request_not_found" });
      await expect(
        harness.service.review(
          seed.ctx,
          requestContext(),
          command(seed, { autoReviewRequestId: createUuidV7() }),
          commandContext(seed.autoReviewRequestId)
        )
      ).rejects.toMatchObject({ code: "review.auto_request_not_found" });
      await expect(
        harness.service.review(seed.ctx, requestContext(), command(seed), commandContext(createUuidV7()))
      ).rejects.toMatchObject({ code: "review.auto_request_not_found" });
      await client.system`update chapters set status = 'USER_REVIEW' where id = ${seed.chapterId}`;
      await expect(
        harness.service.review(
          seed.ctx,
          requestContext(),
          command(seed),
          commandContext(seed.autoReviewRequestId)
        )
      ).rejects.toMatchObject({ code: "review.auto_request_not_found" });

      const stored = await evidence(seed, harness.taskId);
      expect(harness.gateway.calls).toBe(0);
      expect(stored.report).toBeNull();
      expect(stored.usage).toEqual([]);
      expect(stored.taskEvents).toEqual([]);
    } finally {
      await harness.service.close();
    }
  });

  it("quota preflight 拒绝时不调用 provider，并以确定性失败收口 task 而不伪造 LLM 事件", async () => {
    const seed = await seedReviewer();
    const harness = createHarness({
      quotaError: new DomainError("quota.daily_token_limit_reached", {
        params: { scope: "user_daily" }
      })
    });
    try {
      await expect(
        harness.service.review(
          seed.ctx,
          requestContext(),
          command(seed),
          commandContext(seed.autoReviewRequestId)
        )
      ).rejects.toMatchObject({ code: "quota.daily_token_limit_reached", httpStatus: 429 });
      const stored = await evidence(seed, harness.taskId);
      expect(harness.gateway.calls).toBe(0);
      expect(stored.chapter).toMatchObject({ status: "REVIEWING", revision: 7 });
      expect(stored.report).toBeNull();
      expect(stored.usage).toEqual([]);
      expect(
        stored.taskEvents.toSorted((a, b) => a.streamRevision - b.streamRevision).map((e) => e.kind)
      ).toEqual(["agent.task_started", "agent.task_failed"]);
    } finally {
      await harness.service.close();
    }
  });

  it("Gateway L2 content filter 以公开兜底码失败，并保留 call/usage 与 terminal task 审计", async () => {
    const seed = await seedReviewer();
    const harness = createHarness({ failWithContentFilter: true });
    try {
      await expect(
        harness.service.review(
          seed.ctx,
          requestContext(),
          command(seed),
          commandContext(seed.autoReviewRequestId)
        )
      ).rejects.toMatchObject({
        code: "llm.gateway_circuit_tripped",
        params: { gateway_error_code: "llm.content_filtered" }
      });
      const stored = await evidence(seed, harness.taskId);
      expect(stored.chapter).toMatchObject({ status: "REVIEWING", revision: 7 });
      expect(stored.report).toBeNull();
      expect(stored.usage).toHaveLength(1);
      expect(
        stored.taskEvents.toSorted((a, b) => a.streamRevision - b.streamRevision).map((e) => e.kind)
      ).toEqual(["agent.task_started", "llm.error_occurred", "agent.task_failed"]);
      expect(stored.taskEvents.find((event) => event.kind === "llm.error_occurred")?.payload).toEqual({
        task_id: harness.taskId,
        call_id: stored.usage[0]?.callId,
        attempt_no: 1,
        usage_event_ids: [stored.usage[0]?.id],
        error_kind: "llm.content_filtered",
        retry_count: 0,
        usage_available: true
      });
      expect(harness.gateway.calls).toBe(1);
    } finally {
      await harness.service.close();
    }
  });

  it.each([
    {
      label: "未知 dimension",
      mutate: (output: ReturnType<typeof validOutput>) => ({
        ...output,
        issues: [{ ...firstOutputIssue(output), dimension: "pacing" }]
      })
    },
    {
      label: "wire severity 混入内部 schema",
      mutate: (output: ReturnType<typeof validOutput>) => ({
        ...output,
        issues: [{ ...firstOutputIssue(output), severity: "major" }]
      })
    },
    {
      label: "非法 conclusion",
      mutate: (output: ReturnType<typeof validOutput>) => ({
        ...output,
        conclusion: "blocked"
      })
    },
    {
      label: "pass 结论包含 blocking issue",
      mutate: (output: ReturnType<typeof validOutput>) => ({
        ...output,
        conclusion: "pass",
        overall_recommendation: "continue",
        issues: [{ ...firstOutputIssue(output), severity: "blocking", blocks_next_chapter: true }]
      })
    },
    {
      label: "pass 结论包含多条 important issue",
      mutate: (output: ReturnType<typeof validOutput>) => ({
        ...output,
        conclusion: "pass",
        overall_recommendation: "continue"
      })
    },
    {
      label: "blocking issue 未标记 blocks_next_chapter",
      mutate: (output: ReturnType<typeof validOutput>) => ({
        ...output,
        conclusion: "must_revise",
        issues: [{ ...firstOutputIssue(output), severity: "blocking", blocks_next_chapter: false }]
      })
    },
    {
      label: "越权伪造规则化 metrics",
      mutate: (output: ReturnType<typeof validOutput>) => ({
        ...output,
        issues: [{ ...firstOutputIssue(output), metrics: { repeated_short_sentence_ratio: 0.5 } }]
      })
    },
    {
      label: "空 paragraph evidence",
      mutate: (output: ReturnType<typeof validOutput>) => ({
        ...output,
        issues: [{ ...firstOutputIssue(output), evidence_refs: [] }]
      })
    },
    {
      label: "越界 paragraph evidence",
      mutate: (output: ReturnType<typeof validOutput>) => ({
        ...output,
        issues: [
          {
            ...firstOutputIssue(output),
            evidence_refs: [
              {
                kind: "chapter_paragraph",
                chapter_id: firstOutputEvidence(output).chapter_id,
                paragraph_range: [1, 99]
              }
            ]
          }
        ]
      })
    }
  ])("非法 provider 输出：$label → failed_final 且无审核成功副作用", async ({ mutate }) => {
    const seed = await seedReviewer();
    const harness = createHarness({ output: (chapterId) => mutate(validOutput(chapterId)) });
    try {
      const key = commandContext(seed.autoReviewRequestId);
      await expect(
        harness.service.review(seed.ctx, requestContext(), command(seed), key)
      ).rejects.toMatchObject({
        code: "llm.gateway_circuit_tripped",
        params: { gateway_error_code: "llm.schema_validation_failed" }
      });
      const replay = await harness.service.review(seed.ctx, requestContext(), command(seed), key);
      expect(replay).toMatchObject({
        replayed: true,
        responseStatus: 503,
        responseBody: {
          error_code: "llm.gateway_circuit_tripped",
          params: { gateway_error_code: "llm.schema_validation_failed" }
        }
      });

      const stored = await evidence(seed, harness.taskId);
      expect(stored.chapter).toMatchObject({ status: "REVIEWING", revision: 7 });
      expect(stored.report).toBeNull();
      expect(stored.usage).toHaveLength(1);
      expect(
        stored.taskEvents.toSorted((a, b) => a.streamRevision - b.streamRevision).map((e) => e.kind)
      ).toEqual(["agent.task_started", "llm.error_occurred", "agent.task_failed"]);
      expect(harness.gateway.calls).toBe(1);
    } finally {
      await harness.service.close();
    }
  });

  it("Gateway 第二次物理 attempt 成功但 schema 失败时保留最终 attempt 身份", async () => {
    const seed = await seedReviewer();
    const harness = createHarness({ rawContent: "{not-json", successfulAttemptNo: 2 });
    try {
      await expect(
        harness.service.review(
          seed.ctx,
          requestContext(),
          command(seed),
          commandContext(seed.autoReviewRequestId)
        )
      ).rejects.toMatchObject({
        code: "llm.gateway_circuit_tripped",
        params: { gateway_error_code: "llm.schema_validation_failed" }
      });
      const stored = await evidence(seed, harness.taskId);
      expect(stored.usage).toHaveLength(2);
      const finalUsage = stored.usage.at(-1);
      expect(finalUsage?.status).toBe("succeeded");
      expect(stored.taskEvents.find((event) => event.kind === "llm.error_occurred")?.payload).toEqual({
        task_id: harness.taskId,
        call_id: finalUsage?.callId,
        attempt_no: 2,
        usage_event_ids: stored.usage.map((row) => row.id),
        error_kind: "llm.schema_validation_failed",
        retry_count: 1,
        usage_available: true
      });
    } finally {
      await harness.service.close();
    }
  });

  it.each([
    "chapter",
    "report",
    "report-event",
    "completion-event",
    "status-event",
    "task-event",
    "idempotency"
  ] as const)(
    "%s 最终事务步骤异常会整体回滚，保留已计量证据并把同 key 置为 retryable",
    async (failureTarget) => {
      const seed = await seedReviewer();
      let serviceTransactions = 0;
      const injected: WithTenantTransaction = (ctx, fn, options) => {
        serviceTransactions += 1;
        if (serviceTransactions !== 3) return withTenantTransaction(ctx, fn, options);
        return withTenantTransaction(
          ctx,
          (db) => {
            const failingDb: TenantDb = {
              ...db,
              ...(failureTarget === "chapter"
                ? {
                    chapters: {
                      listChapters: db.chapters.listChapters.bind(db.chapters),
                      findChapterById: db.chapters.findChapterById.bind(db.chapters),
                      findRecentPublishedBefore: db.chapters.findRecentPublishedBefore.bind(db.chapters),
                      insertChapter: db.chapters.insertChapter.bind(db.chapters),
                      updateChapterStatus: () => Promise.reject(new Error("injected chapter status failure")),
                      lockChapterForReviewDecision: db.chapters.lockChapterForReviewDecision.bind(
                        db.chapters
                      ),
                      lockChapterForDraftSave: db.chapters.lockChapterForDraftSave.bind(db.chapters),
                      saveDraft: db.chapters.saveDraft.bind(db.chapters),
                      publishGitRef: db.chapters.publishGitRef.bind(db.chapters),
                      clearPublishedDraftIfCurrent: db.chapters.clearPublishedDraftIfCurrent.bind(
                        db.chapters
                      ),
                      lockChapterRevision: db.chapters.lockChapterRevision.bind(db.chapters),
                      revertGitRef: db.chapters.revertGitRef.bind(db.chapters),
                      transitionChapterState: db.chapters.transitionChapterState.bind(db.chapters)
                    }
                  }
                : {}),
              ...(failureTarget === "report"
                ? {
                    reviewReports: {
                      insertReport: () => Promise.reject(new Error("injected review report failure")),
                      findReportById: db.reviewReports.findReportById.bind(db.reviewReports),
                      lockReportForReviewDecision: db.reviewReports.lockReportForReviewDecision.bind(
                        db.reviewReports
                      ),
                      findLatestByChapter: db.reviewReports.findLatestByChapter.bind(db.reviewReports),
                      listReportsByChapter: db.reviewReports.listReportsByChapter.bind(db.reviewReports)
                    }
                  }
                : {}),
              ...(["report-event", "completion-event", "status-event", "task-event"].includes(failureTarget)
                ? {
                    eventStore: {
                      append: (input) =>
                        input.kind ===
                        (
                          {
                            "report-event": "review.report_created",
                            "completion-event": "llm.stream_completed",
                            "status-event": "chapter.status_changed",
                            "task-event": "agent.task_completed"
                          } as Record<string, string>
                        )[failureTarget]
                          ? Promise.reject(new Error("injected review event failure"))
                          : db.eventStore.append(input),
                      list: db.eventStore.list.bind(db.eventStore),
                      findAutoReviewEventById: db.eventStore.findAutoReviewEventById.bind(db.eventStore),
                      listAutoReviewSettlements: db.eventStore.listAutoReviewSettlements.bind(db.eventStore)
                    } satisfies TenantDb["eventStore"]
                  }
                : {}),
              ...(failureTarget === "idempotency"
                ? {
                    idempotency: {
                      hasOperation: db.idempotency.hasOperation.bind(db.idempotency),
                      begin: db.idempotency.begin.bind(db.idempotency),
                      markSucceeded: () => Promise.reject(new Error("injected success snapshot failure")),
                      markFailedRetryable: db.idempotency.markFailedRetryable.bind(db.idempotency),
                      markFailedFinal: db.idempotency.markFailedFinal.bind(db.idempotency)
                    }
                  }
                : {})
            };
            return fn(failingDb);
          },
          options
        );
      };
      const harness = createHarness({ withTransaction: injected });
      const key = commandContext(seed.autoReviewRequestId);
      try {
        await expect(
          harness.service.review(seed.ctx, requestContext(), command(seed), key)
        ).rejects.toMatchObject({ code: "system.unknown", idempotencyFinal: false });

        const stored = await evidence(seed, harness.taskId);
        expect(stored.chapter).toMatchObject({ status: "REVIEWING", revision: 7 });
        expect(stored.report).toBeNull();
        expect(stored.usage).toHaveLength(1);
        expect(stored.chapterEvents.filter((event) => event.kind === "review.report_created")).toEqual([]);
        expect(
          stored.taskEvents.toSorted((a, b) => a.streamRevision - b.streamRevision).map((e) => e.kind)
        ).toEqual(["agent.task_started", "llm.error_occurred"]);
        const rows = await client.system<{ status: string; error_code: string | null }[]>`
        select status, error_code
        from idempotency_keys
        where tenant_id = ${seed.ctx.tenantId} and idempotency_key = ${key.idempotencyKey}
      `;
        expect(rows).toEqual([{ status: "failed_retryable", error_code: "system.unknown" }]);
      } finally {
        await harness.service.close();
      }
    }
  );

  it("大量 retry audit 不会挤掉唯一 task_started 并在重试时重复追加", async () => {
    const seed = await seedReviewer();
    let serviceTransactions = 0;
    const injected: WithTenantTransaction = (ctx, fn, options) => {
      serviceTransactions += 1;
      if (serviceTransactions !== 3) return withTenantTransaction(ctx, fn, options);
      return withTenantTransaction(
        ctx,
        (db) =>
          fn({
            ...db,
            reviewReports: {
              insertReport: () => Promise.reject(new Error("injected first final transaction failure")),
              findReportById: db.reviewReports.findReportById.bind(db.reviewReports),
              lockReportForReviewDecision: db.reviewReports.lockReportForReviewDecision.bind(
                db.reviewReports
              ),
              findLatestByChapter: db.reviewReports.findLatestByChapter.bind(db.reviewReports),
              listReportsByChapter: db.reviewReports.listReportsByChapter.bind(db.reviewReports)
            }
          }),
        options
      );
    };
    const harness = createHarness({ withTransaction: injected });
    const key = commandContext(seed.autoReviewRequestId);
    try {
      await expect(
        harness.service.review(seed.ctx, requestContext(), command(seed), key)
      ).rejects.toMatchObject({ code: "system.unknown", idempotencyFinal: false });

      await withTenantTransaction(seed.ctx, async (db) => {
        for (let index = 0; index < 256; index += 1) {
          await db.eventStore.append({
            tenantId: seed.ctx.tenantId,
            projectId: seed.projectId,
            streamId: `agent_task:${harness.taskId}`,
            kind: "llm.error_occurred",
            actorType: "reviewer",
            actorId: seed.ctx.userId,
            entityRef: { kind: "agent_task", id: harness.taskId },
            payload: {
              task_id: harness.taskId,
              attempt_no: 1,
              usage_event_ids: [],
              error_kind: `retry_fixture_${String(index)}`,
              retry_count: index,
              usage_available: false
            }
          });
        }
      });

      const retry = await harness.service.review(seed.ctx, requestContext(), command(seed), key);
      expect(retry.replayed).toBe(false);
      const started = await withTenantTransaction(seed.ctx, (db) =>
        db.eventStore.list({
          streamId: `agent_task:${harness.taskId}`,
          kind: "agent.task_started",
          limit: 10
        })
      );
      expect(started).toHaveLength(1);
      expect(harness.gateway.calls).toBe(2);
    } finally {
      await harness.service.close();
    }
  });

  it("畸形 JSON 与合法 JSON 的 schema 失败使用同一稳定错误与 terminal audit", async () => {
    const seed = await seedReviewer();
    const harness = createHarness({ rawContent: "{not-json" });
    try {
      await expect(
        harness.service.review(
          seed.ctx,
          requestContext(),
          command(seed),
          commandContext(seed.autoReviewRequestId)
        )
      ).rejects.toMatchObject({
        code: "llm.gateway_circuit_tripped",
        params: { gateway_error_code: "llm.schema_validation_failed" }
      });
      const stored = await evidence(seed, harness.taskId);
      expect(stored.report).toBeNull();
      expect(stored.taskEvents.map((event) => event.kind)).toEqual([
        "agent.task_failed",
        "llm.error_occurred",
        "agent.task_started"
      ]);
    } finally {
      await harness.service.close();
    }
  });
});
