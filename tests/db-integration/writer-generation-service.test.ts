/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：以真实 PostgreSQL 验证 Writer 生成编排、失败收敛、orphan 接管与严格恢复。
 */

import { freezeReviewBasis } from "../../packages/core/src/services/frozen-review-basis.ts";
import { openAuthorFixture } from "./author-fixture.ts";
import { idOf, materialBook, originalText } from "./material-book.ts";
import { RulePatchRequestSchema, WriterSseChunkSchema } from "@narrative-maestro/shared";
import type postgres from "postgres";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import {
  buildSystemDb,
  buildTenantDb,
  computeRequestHash,
  createDbClient,
  createIdempotentUnitOfWork,
  createPgTransactions,
  createWriterGenerationService,
  GitContentConflictError,
  loadDbPoolConfigFromEnv,
  parseWriterCommitTrailers,
  sha256Hex,
  WriterGatewayError
} from "@narrative-maestro/core";
import type {
  AssembledContext,
  ChapterId,
  ChapterRecord,
  ChapterStreamLease,
  ChapterStreamLeaseService,
  CommitFileInput,
  ContentSafetyService,
  ContentSafetyResult,
  DbClient,
  GenerateChapterCommand,
  GitContentStore,
  GitHistoryReader,
  LeaseRenewalOutcome,
  LeaseRenewalSupervisor,
  ProjectId,
  RequestContext,
  RuleId,
  TenantContext,
  VolumeId,
  WithIdempotentUnitOfWork,
  WithSystemTransaction,
  WithTenantTransaction,
  WriterGenerationEvent,
  WriterGenerationService,
  WriterGatewayStreamEvent,
  WriterLlmGatewayPort
} from "@narrative-maestro/core";
import { createUuidV7, type FrozenReviewBasisV1, type UUIDv7 } from "@narrative-maestro/shared";

import {
  writerTerminalOutcomeToSnapshot,
  writerTerminalSnapshotToOutcome
} from "../../apps/api/src/lib/wire/writer-terminal-mapper.ts";

const MODEL = "mock-writer";
const HASH_PLACEHOLDER = "0".repeat(64);

interface TestBarrier {
  readonly entered: Promise<void>;
  wait(): Promise<void>;
  release(): void;
}

function createTestBarrier(): TestBarrier {
  let signalEntered: () => void = () => undefined;
  let releaseWaiter: () => void = () => undefined;
  let released = false;
  const entered = new Promise<void>((resolve) => {
    signalEntered = resolve;
  });
  const releasedPromise = new Promise<void>((resolve) => {
    releaseWaiter = resolve;
  });
  return {
    entered,
    wait: () => {
      signalEntered();
      return releasedPromise;
    },
    release: () => {
      if (released) return;
      released = true;
      releaseWaiter();
    }
  };
}

function abortedSignalError(signal: AbortSignal): Error {
  try {
    signal.throwIfAborted();
  } catch (cause) {
    return cause instanceof Error ? cause : new Error("测试 execution signal 已取消", { cause });
  }
  return new Error("测试 execution signal 尚未取消");
}

interface WriterSeed {
  readonly ctx: TenantContext;
  readonly projectId: ProjectId;
  readonly volumeId: VolumeId;
  readonly chapterId: ChapterId;
  readonly ruleId: RuleId;
}

interface FakeGit extends GitContentStore, GitHistoryReader {
  readonly commitInputs: readonly Readonly<CommitFileInput>[];
  readonly commitCalls: number;
  readonly readCalls: number;
  setCommitted(content: string, sha: string, message: string): void;
}

interface FakeGitOptions {
  readonly beforeCommit?: (callNo: number, executionSignal?: AbortSignal) => Promise<void>;
  readonly afterCommit?: () => Promise<void>;
  readonly beforeListCommits?: (callNo: number) => Promise<void>;
}

function createFakeGit(options: Readonly<FakeGitOptions> = {}): FakeGit {
  let current: { content: string; sha: string; message: string } | null = null;
  let commitCalls = 0;
  let readCalls = 0;
  let listCommitCalls = 0;
  const commitInputs: Readonly<CommitFileInput>[] = [];

  return {
    get commitInputs() {
      return commitInputs;
    },
    get commitCalls() {
      return commitCalls;
    },
    get readCalls() {
      return readCalls;
    },
    setCommitted(content, sha, message) {
      current = { content, sha, message };
    },
    getFile: (_repo, _path, ref) => {
      readCalls += 1;
      if (current === null || (ref !== "main" && ref !== current.sha)) return Promise.resolve(null);
      return Promise.resolve({
        content: current.content,
        blobSha: `blob-${current.sha}`,
        lastCommitSha: current.sha
      });
    },
    commitFile: async (input, requestOptions) => {
      commitCalls += 1;
      commitInputs.push(input);
      const actualBase = current?.sha ?? null;
      if (input.expectedBaseGitRef !== undefined && input.expectedBaseGitRef !== actualBase) {
        throw new GitContentConflictError(input.expectedBaseGitRef, actualBase);
      }
      await options.beforeCommit?.(commitCalls, requestOptions?.executionSignal);
      if (current !== null && sha256Hex(current.content) === input.contentHash) {
        const reused = {
          sha: current.sha,
          reused: true,
          previousContentLength: current.content.length
        };
        await options.afterCommit?.();
        return reused;
      }
      const previousContentLength = current?.content.length ?? null;
      const sha = (commitCalls + 10).toString(16).padStart(40, "a").slice(-40);
      current = { content: input.content, sha, message: input.message };
      await options.afterCommit?.();
      return { sha, reused: false, previousContentLength };
    },
    listCommits: async (_repo, _path, query) => {
      listCommitCalls += 1;
      await options.beforeListCommits?.(listCommitCalls);
      if (query.ref !== current?.sha) return Promise.resolve([]);
      return [{ sha: current.sha, message: current.message }];
    }
  };
}

interface FakeLease extends ChapterStreamLeaseService {
  readonly acquireCalls: number;
  readonly ownerCheckCalls: number;
  readonly releaseCalls: number;
  setOwner(ownsLease: boolean): void;
  resolveRenewal(outcome: LeaseRenewalOutcome): void;
}

type FakeLeaseAcquireMode = "acquired" | "locked" | "unavailable";
type FakeLeaseOwnerCheckMode = "owned" | "owner_lost" | "unavailable";

interface FakeLeaseOptions {
  readonly acquireModes?: readonly FakeLeaseAcquireMode[];
  readonly ownerCheckModes?: readonly FakeLeaseOwnerCheckMode[];
  readonly beforeOwnerCheck?: (callNo: number) => Promise<void>;
  readonly beforeRelease?: (callNo: number) => Promise<void>;
  readonly releaseFailure?: Error;
  readonly startRenewalFailure?: Error;
}

function createFakeLease(options: Readonly<FakeLeaseOptions> = {}): FakeLease {
  let acquireCalls = 0;
  let ownerCheckCalls = 0;
  let releaseCalls = 0;
  let ownsLease = true;
  let renewalSettled = false;
  let resolveRenewalOutcome: ((outcome: LeaseRenewalOutcome) => void) | undefined;
  const leaseFor = (tenantId: string, chapterId: string): ChapterStreamLease => ({
    tenantId,
    chapterId,
    key: `test:${tenantId}:${chapterId}`,
    ownerToken: createUuidV7(),
    connectionEpoch: 1
  });

  return {
    get acquireCalls() {
      return acquireCalls;
    },
    get ownerCheckCalls() {
      return ownerCheckCalls;
    },
    get releaseCalls() {
      return releaseCalls;
    },
    setOwner(nextOwnsLease) {
      ownsLease = nextOwnsLease;
    },
    resolveRenewal(outcome) {
      if (resolveRenewalOutcome === undefined) throw new Error("续租监督器尚未启动");
      if (renewalSettled) throw new Error("续租监督器已经结束");
      renewalSettled = true;
      resolveRenewalOutcome(outcome);
    },
    acquire: (tenantId, chapterId) => {
      acquireCalls += 1;
      const acquireMode =
        options.acquireModes?.[acquireCalls - 1] ?? options.acquireModes?.at(-1) ?? "acquired";
      if (acquireMode === "unavailable") {
        return Promise.reject(new Error("Valkey unavailable"));
      }
      if (acquireMode === "locked") return Promise.resolve({ acquired: false });
      return Promise.resolve({ acquired: true, lease: leaseFor(tenantId, chapterId) });
    },
    renew: () => Promise.resolve(true),
    isOwner: async () => {
      ownerCheckCalls += 1;
      await options.beforeOwnerCheck?.(ownerCheckCalls);
      const ownerCheckMode =
        options.ownerCheckModes?.[ownerCheckCalls - 1] ?? options.ownerCheckModes?.at(-1) ?? "owned";
      if (ownerCheckMode === "unavailable") {
        throw new Error("Valkey owner check unavailable");
      }
      if (ownerCheckMode === "owner_lost") return false;
      return ownsLease;
    },
    release: async () => {
      releaseCalls += 1;
      await options.beforeRelease?.(releaseCalls);
      if (options.releaseFailure !== undefined) throw options.releaseFailure;
      return true;
    },
    startRenewal: () => {
      if (options.startRenewalFailure !== undefined) throw options.startRenewalFailure;
      renewalSettled = false;
      const outcome = new Promise<LeaseRenewalOutcome>((resolve) => {
        resolveRenewalOutcome = resolve;
      });
      const supervisor: LeaseRenewalSupervisor = {
        outcome,
        stop: () => {
          if (!renewalSettled) {
            renewalSettled = true;
            resolveRenewalOutcome?.({ kind: "stopped" });
          }
          return Promise.resolve();
        }
      };
      return supervisor;
    },
    close: () => Promise.resolve()
  };
}

function assembledContext(
  taskId: UUIDv7,
  chapterRevision: number,
  ruleRevision: number,
  baseGitRef: string | null,
  reviewBasis: FrozenReviewBasisV1
): AssembledContext {
  return {
    messages: [{ role: "user", content: "依据细纲生成本章正文" }],
    baseline: { items: [] },
    extensions: { items: [] },
    metadata: {
      taskId,
      inputBudgetTokens: 100_000,
      sourceSnapshot: { kind: "writer", chapterRevision, ruleRevision, baseGitRef, reviewBasis },
      totalTokensUsed: 20,
      itemsIncluded: ["chapter_detailed_outline"],
      itemsDropped: [],
      itemsUnavailable: [],
      degradationLevel: 0,
      assemblyFingerprint: HASH_PLACEHOLDER,
      stablePrefixHash: HASH_PLACEHOLDER,
      dynamicSuffixHash: HASH_PLACEHOLDER,
      cacheEligibleTokensEstimate: 0
    }
  };
}

let client: DbClient;
let withTenantTransaction: WithTenantTransaction;
let withSystemTransaction: WithSystemTransaction;
let withIdempotentUnitOfWork: WithIdempotentUnitOfWork;

beforeAll(async () => {
  client = await createDbClient(loadDbPoolConfigFromEnv(process.env));
  const transactions = createPgTransactions({ client, buildTenantDb, buildSystemDb });
  withTenantTransaction = transactions.withTenantTransaction;
  withSystemTransaction = transactions.withSystemTransaction;
  ({ withIdempotentUnitOfWork } = createIdempotentUnitOfWork({
    withTenantTransaction
  }));
});

afterAll(async () => {
  await client.close();
});

async function seedWriter(): Promise<WriterSeed> {
  const userId = createUuidV7();
  const tenantId = createUuidV7();
  const projectId = createUuidV7();
  const volumeId = createUuidV7();
  const chapterId = createUuidV7();
  const ruleId = createUuidV7();
  await client.system`insert into users (id, email) values (${userId}, ${`${userId}@writer.test`})`;
  await withSystemTransaction((system) =>
    system.tenants.insertTenantWithOwner({
      id: tenantId,
      name: `writer-${tenantId.slice(0, 8)}`,
      ownerUserId: userId
    })
  );
  const ctx: TenantContext = { tenantId, userId, userName: "Writer Tester" };
  await withTenantTransaction(ctx, async (db) => {
    await db.projects.insertProject({
      id: projectId,
      tenantId,
      title: `writer-project-${projectId}`,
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
      goal: "找到失落的线索",
      conflict: "时间正在耗尽",
      climax: "揭开第一层真相",
      hook: "门后传来钟声",
      chapterRange: "[1,100001)",
      relatedPlotlines: [],
      metadata: {}
    });
    await db.rules.insertRule({
      id: ruleId,
      tenantId,
      projectId,
      volumeId,
      chapterNumber: 1,
      detailedOutline: "主人公在雨夜找到关键线索，并决定进入旧宅。",
      writingConstraints: { pov: "limited" },
      hookDesign: { ending: "door_opens" }
    });
    await db.chapters.insertChapter({
      id: chapterId,
      tenantId,
      projectId,
      volumeId,
      chapterNumber: 1,
      title: "雨夜旧宅"
    });
  });
  return { ctx, projectId, volumeId, chapterId, ruleId };
}

interface FakeGateway extends WriterLlmGatewayPort {
  readonly calls: number;
  readonly started: Promise<void>;
}

interface FakeGatewayOptions {
  readonly content?: string;
  readonly failure?: { readonly code: "llm.provider_timeout"; readonly retryable: boolean };
  readonly planFailure?: {
    readonly code: "llm.provider_unsupported";
    readonly retryable: boolean;
  };
  readonly waitForAbort?: boolean;
  readonly afterUsage?: () => Promise<void>;
  readonly beforeFailure?: () => Promise<void>;
  readonly costMicrounits?: number;
  readonly inputBudgetTokens?: number;
}

function createFakeGateway(
  seed: Readonly<WriterSeed>,
  gatewayOptions: Readonly<FakeGatewayOptions> = {}
): FakeGateway {
  let calls = 0;
  let resolveStarted: () => void = () => undefined;
  const started = new Promise<void>((resolve) => {
    resolveStarted = resolve;
  });
  const content = gatewayOptions.content ?? "雨水沿着门楣落下，他握紧线索推开旧宅大门。";
  return {
    get calls() {
      return calls;
    },
    started,
    planCall: () => {
      if (gatewayOptions.planFailure !== undefined) {
        throw new WriterGatewayError(
          gatewayOptions.planFailure.code,
          gatewayOptions.planFailure.retryable,
          {},
          [],
          null
        );
      }
      return {
        model: MODEL,
        inputBudgetTokens: gatewayOptions.inputBudgetTokens ?? 100_000,
        maxOutputTokens: 16_000,
        contextWindowTokens: 131_072
      };
    },
    async callStream(meterContext, request, observer, options) {
      calls += 1;
      resolveStarted();
      options.executionSignal.throwIfAborted();
      await observer.onEvent({ type: "progress", stage: "calling_provider", attemptNo: 1 });
      if (gatewayOptions.failure !== undefined) {
        await gatewayOptions.beforeFailure?.();
        const failedCallId = createUuidV7();
        await observer.onEvent({ type: "progress", stage: "calling_provider", attemptNo: 2 });
        throw new WriterGatewayError(gatewayOptions.failure.code, gatewayOptions.failure.retryable, {}, [], {
          callId: failedCallId,
          attemptNo: 2,
          retryCount: 1
        });
      }
      if (gatewayOptions.waitForAbort === true) {
        if (!options.executionSignal.aborted) {
          await new Promise<void>((resolve) => {
            options.executionSignal.addEventListener(
              "abort",
              () => {
                resolve();
              },
              { once: true }
            );
          });
        }
        throw new WriterGatewayError("llm.cancelled", true, {}, [], null, options.executionSignal.reason);
      }
      await observer.onEvent({ type: "progress", stage: "streaming", attemptNo: 1 });
      await observer.onEvent({ type: "content", text: content, contentOffset: content.length });

      const callId = createUuidV7();
      const usage = await withTenantTransaction(seed.ctx, (db) =>
        db.usage.appendUsageEvent({
          tenantId: meterContext.tenantId,
          userId: meterContext.userId,
          projectId: meterContext.projectId,
          chapterId: meterContext.chapterId,
          callId,
          taskId: request.taskId,
          taskKind: request.taskKind,
          provider: "mock_writer",
          modelRequested: request.model ?? MODEL,
          modelUsed: request.model ?? MODEL,
          status: "succeeded",
          isByok: false,
          inputTokens: 20,
          outputTokens: 12,
          cacheHitTokens: 0,
          cacheCreationTokens: 0,
          costMicrounits: gatewayOptions.costMicrounits ?? 0,
          currency: "CNY",
          traceId: request.traceId,
          errorCode: null,
          periodMonth: "2026-08-01"
        })
      );
      const usageEvent: WriterGatewayStreamEvent = {
        type: "usage",
        attempt: {
          callId,
          usageEventId: usage.id,
          attemptNo: 1,
          attemptStatus: "succeeded",
          providerFamily: "mock",
          modelUsed: request.model ?? MODEL,
          inputTokens: 20,
          outputTokens: 12,
          cacheHitTokens: 0,
          cacheCreationTokens: 0,
          costMicrounits: gatewayOptions.costMicrounits ?? 0,
          currency: "CNY"
        }
      };
      await observer.onEvent(usageEvent);
      await gatewayOptions.afterUsage?.();
      return { content, finalCallId: callId, usageEventIds: [usage.id] };
    }
  };
}

interface HarnessOptions {
  readonly git?: FakeGit;
  readonly lease?: FakeLease;
  readonly gateway?: FakeGateway;
  readonly safetyResult?: ContentSafetyResult;
  readonly safetyCheck?: ContentSafetyService["check"];
  readonly afterContextSnapshot?: (executionSignal?: AbortSignal) => Promise<void>;
  readonly toTerminalSnapshot?: typeof writerTerminalOutcomeToSnapshot;
  readonly onBackgroundError?: (channel: string, error: unknown) => void;
  readonly onAutoReviewWake?: (requestId: UUIDv7) => Promise<void> | void;
  readonly serviceWithTransaction?: WithTenantTransaction;
}

interface WriterHarness {
  readonly service: WriterGenerationService;
  readonly git: FakeGit;
  readonly lease: FakeLease;
  readonly gateway: FakeGateway;
}

function createHarness(seed: Readonly<WriterSeed>, options: Readonly<HarnessOptions> = {}): WriterHarness {
  const git = options.git ?? createFakeGit();
  const lease = options.lease ?? createFakeLease();
  const gateway = options.gateway ?? createFakeGateway(seed);
  const service = createWriterGenerationService({
    withTenantTransaction: options.serviceWithTransaction ?? withTenantTransaction,
    withIdempotentUnitOfWork,
    ...(options.onAutoReviewWake === undefined
      ? {}
      : { autoReviewWakeSink: { wake: options.onAutoReviewWake } }),
    contextOrchestrator: {
      assemble: async (ctx, request, executionOptions) => {
        const snapshot = await withTenantTransaction(ctx, async (db) => {
          const chapter = await db.chapters.findChapterById(seed.chapterId);
          const rule = await db.rules.findRuleById(seed.ruleId);
          if (chapter === null || rule === null) throw new Error("Writer fixture 资源丢失");
          return {
            chapterRevision: chapter.revision,
            ruleRevision: request.writerBasis?.rule_revision ?? rule.revision,
            baseGitRef: chapter.gitRef,
            reviewBasis: request.writerBasis ?? freezeReviewBasis(rule)
          };
        });
        await options.afterContextSnapshot?.(executionOptions?.executionSignal);
        if (request.taskId === undefined) throw new Error("Writer assemble 缺 taskId");
        return assembledContext(
          request.taskId,
          snapshot.chapterRevision,
          snapshot.ruleRevision,
          snapshot.baseGitRef,
          snapshot.reviewBasis
        );
      }
    },
    gateway,
    quotaPreflight: { assertAllowed: () => Promise.resolve() },
    leaseService: lease,
    gitContentStore: git,
    gitHistoryReader: git,
    contentSafetyService: {
      check:
        options.safetyCheck ??
        (() => Promise.resolve(options.safetyResult ?? { ok: true, blocked_terms: [] }))
    },
    toChapterConflictCurrent: (code, chapter) => ({
      code,
      chapter_id: chapter.id,
      revision: chapter.revision,
      git_ref: chapter.gitRef
    }),
    toRuleConflictCurrent: (rule) => ({ rule_id: rule.id, revision: rule.revision }),
    toTerminalSnapshot: options.toTerminalSnapshot ?? writerTerminalOutcomeToSnapshot,
    fromTerminalSnapshot: writerTerminalSnapshotToOutcome,
    ...(options.onBackgroundError === undefined ? {} : { onBackgroundError: options.onBackgroundError })
  });
  return { service, git, lease, gateway };
}

function command(seed: Readonly<WriterSeed>, chapterRevision = 1): GenerateChapterCommand {
  return {
    chapterId: seed.chapterId,
    chapterRevision,
    ruleId: seed.ruleId,
    ruleRevision: 1,
    modelOverride: null
  };
}

function requestContext(): RequestContext {
  return { requestId: createUuidV7(), traceId: createUuidV7(), startedAt: new Date() };
}

function commandContext(idempotencyKey = createUuidV7()) {
  return {
    operationType: "chapter.generate" as const,
    idempotencyKey: `chapter.generate:${idempotencyKey}`
  };
}

function readChapter(seed: Readonly<WriterSeed>): Promise<ChapterRecord | null> {
  return withTenantTransaction(seed.ctx, (db) => db.chapters.findChapterById(seed.chapterId));
}

async function readEventKinds(seed: Readonly<WriterSeed>): Promise<readonly string[]> {
  const events = await withTenantTransaction(seed.ctx, (db) =>
    db.eventStore.list({ entityRef: { kind: "chapter", id: seed.chapterId }, limit: 50 })
  );
  return events.map((event) => event.kind);
}

async function readEventPayloads(seed: Readonly<WriterSeed>, kind: string): Promise<readonly unknown[]> {
  const events = await withTenantTransaction(seed.ctx, (db) =>
    db.eventStore.list({ entityRef: { kind: "chapter", id: seed.chapterId }, kind, limit: 50 })
  );
  return events.map((event) => event.payload);
}

function requireEventPayload(value: unknown): object {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error("期望 EventStore payload 为对象");
  }
  return value;
}

async function seedStreamingEvidence(
  seed: Readonly<WriterSeed>,
  taskId: UUIDv7,
  legacy = false,
  streamId?: string
): Promise<ChapterRecord> {
  return withTenantTransaction(seed.ctx, async (db) => {
    const before = await db.chapters.findChapterById(seed.chapterId);
    if (before === null) throw new Error("Writer fixture chapter 丢失");
    const streaming = await db.chapters.transitionChapterState({
      chapterId: seed.chapterId,
      fromStatus: "BACKLOG",
      fromDraftSubstate: null,
      toStatus: "DRAFTING",
      toDraftSubstate: "streaming",
      expectedRevision: before.revision,
      expectedGitRef: null
    });
    if (streaming === null) throw new Error("Writer fixture 无法进入 streaming");
    const rule = await db.rules.findRuleById(seed.ruleId);
    if (rule === null) throw new Error("Writer fixture rule 丢失");
    await db.eventStore.append({
      tenantId: seed.ctx.tenantId,
      projectId: seed.projectId,
      ...(streamId === undefined ? {} : { streamId }),
      kind: "chapter.status_changed",
      kindVersion: legacy ? 1 : 2,
      actorType: "writer",
      actorId: seed.ctx.userId,
      entityRef: { kind: "chapter", id: seed.chapterId },
      payload: {
        from_status: before.status,
        to_status: streaming.status,
        from_draft_substate: before.draftSubstate,
        to_draft_substate: "streaming",
        task_id: taskId,
        before_revision: before.revision,
        after_revision: streaming.revision,
        request_chapter_revision: before.revision,
        rule_id: seed.ruleId,
        rule_revision: 1,
        base_git_ref: null,
        ...(legacy ? {} : { review_basis: freezeReviewBasis(rule) })
      },
      traceId: createUuidV7()
    });
    return streaming;
  });
}

interface RecoveryEvidence {
  readonly taskId: UUIDv7;
  readonly command: GenerateChapterCommand;
  readonly commandContext: ReturnType<typeof commandContext>;
  readonly git: FakeGit;
}

async function seedRecoveryEvidence(
  seed: Readonly<WriterSeed>,
  { legacy = false, paused = true, prepared = true, git = createFakeGit() } = {}
): Promise<RecoveryEvidence> {
  const taskId = createUuidV7();
  const streaming = await seedStreamingEvidence(seed, taskId, legacy);
  if (paused)
    await withTenantTransaction(seed.ctx, async (db) => {
      const paused = await db.chapters.transitionChapterState({
        chapterId: seed.chapterId,
        fromStatus: "DRAFTING",
        fromDraftSubstate: "streaming",
        toStatus: "DRAFTING",
        toDraftSubstate: "paused",
        expectedRevision: streaming.revision,
        expectedGitRef: null
      });
      if (paused === null) throw new Error("Writer recovery fixture 无法进入 paused");
      await db.eventStore.append({
        tenantId: seed.ctx.tenantId,
        projectId: seed.projectId,
        kind: "chapter.status_changed",
        actorType: "writer",
        actorId: seed.ctx.userId,
        entityRef: { kind: "chapter", id: seed.chapterId },
        payload: {
          from_status: streaming.status,
          to_status: paused.status,
          from_draft_substate: streaming.draftSubstate,
          to_draft_substate: paused.draftSubstate,
          task_id: taskId,
          before_revision: streaming.revision,
          after_revision: paused.revision,
          request_chapter_revision: 1,
          rule_id: seed.ruleId,
          rule_revision: 1,
          base_git_ref: null,
          reason: "gitea.unavailable"
        },
        traceId: createUuidV7()
      });
    });

  const content = "旧任务已经提交、等待 PostgreSQL 恢复的正文。";
  const contentHash = sha256Hex(content);
  const sha = "d".repeat(40);
  if (prepared)
    git.setCommitted(
      content,
      sha,
      ["[writer] draft: chapter 1", "", `NM-Task-Id: ${taskId}`, `NM-Content-SHA256: ${contentHash}`].join(
        "\n"
      )
    );
  await withTenantTransaction(seed.ctx, async (db) => {
    const callId = createUuidV7();
    const usage = await db.usage.appendUsageEvent({
      tenantId: seed.ctx.tenantId,
      userId: seed.ctx.userId,
      projectId: seed.projectId,
      chapterId: seed.chapterId,
      callId,
      taskId,
      taskKind: "writer_chapter_draft",
      provider: "mock_writer",
      modelRequested: MODEL,
      modelUsed: MODEL,
      status: "succeeded",
      isByok: false,
      inputTokens: 10,
      outputTokens: 8,
      cacheHitTokens: 0,
      cacheCreationTokens: 0,
      costMicrounits: 0,
      currency: "CNY",
      traceId: createUuidV7(),
      errorCode: null,
      periodMonth: "2026-08-01"
    });
    if (!prepared) return;
    await db.eventStore.append({
      tenantId: seed.ctx.tenantId,
      projectId: seed.projectId,
      kind: "writer.output_prepared",
      actorType: "writer",
      actorId: seed.ctx.userId,
      entityRef: { kind: "chapter", id: seed.chapterId },
      payload: {
        task_id: taskId,
        chapter_id: seed.chapterId,
        base_git_ref: null,
        content_hash: contentHash,
        final_call_id: callId,
        usage_event_ids: [usage.id],
        total_chunks: 1
      },
      traceId: createUuidV7()
    });
  });
  const cmd = command(seed);
  const cmdCtx = commandContext();
  await client.system`
    insert into idempotency_keys
      (id, tenant_id, user_id, operation_type, idempotency_key, request_hash,
       operation_context, status, response_status, response_body, error_code, expires_at)
    values
      (${createUuidV7()}, ${seed.ctx.tenantId}, ${seed.ctx.userId}, 'chapter.generate',
       ${cmdCtx.idempotencyKey}, ${computeRequestHash("chapter.generate", cmd)},
       ${JSON.stringify({ v: 1, task_id: taskId, chapter_id: seed.chapterId })}::jsonb,
       'failed_retryable', 503, ${JSON.stringify({ error_code: "gitea.unavailable", params: {} })}::jsonb,
       'gitea.unavailable', now() + interval '1 hour')
  `;
  return { taskId, command: cmd, commandContext: cmdCtx, git };
}

describe("WriterGenerationService（真 PG）", () => {
  it("再次生成时在历史物理流内回放来源、进入在审的状态和新请求", async () => {
    const seed = await seedWriter();
    const { ctx, chapterId, projectId, ruleId } = seed;
    const streamId = `CHAPTER:${chapterId.toUpperCase()}`;
    const baseSha = "b".repeat(40);
    const previousBody = "旧版正文";
    await withTenantTransaction(ctx, async (db) => {
      const identity = {
        tenantId: ctx.tenantId,
        projectId,
        streamId,
        entityRef: { kind: "chapter", id: chapterId }
      } as const;
      const publish = (target: string) =>
        db.eventStore.append({
          ...identity,
          streamId: target,
          kind: "chapter.published",
          actorType: "user",
          actorId: ctx.userId,
          gitRef: baseSha,
          payload: {
            git_ref: baseSha,
            content_hash: sha256Hex(previousBody),
            change_size: previousBody.length,
            idempotency_key: `chapter.publish:${createUuidV7()}`,
            commit_message: "旧版提交"
          }
        });
      // 规范流有更长的历史。若终态拆到两条流，同事务的中间状态就会排在 REVIEWING 前面。
      for (let index = 0; index < 5; index++) await publish(`chapter:${chapterId}`);
      const cause = await publish(streamId);
      await db.eventStore.append({
        ...identity,
        kind: "review.auto_requested",
        actorType: "system",
        gitRef: baseSha,
        causeEventId: cause.eventId,
        payload: {
          chapter_id: chapterId,
          chapter_revision: 3,
          git_ref: baseSha,
          round: "textual",
          source: "author_publish",
          requested_by_user_id: ctx.userId,
          review_basis: {
            v: 1,
            rule_id: ruleId,
            rule_revision: 1,
            detailed_outline: "旧版细纲",
            writing_constraints: {},
            hook_design: {},
            author_intent_ids: []
          }
        }
      });
    });
    await client.system`update chapters set status='REVISING', revision=5, git_ref=${baseSha}
      where id=${chapterId} and tenant_id=${ctx.tenantId}`;
    const harness = createHarness(seed);
    harness.git.setCommitted(previousBody, baseSha, "[author] previous version");
    try {
      const request = requestContext();
      const started = await harness.service.startGeneration(
        ctx,
        request,
        command(seed, 5),
        commandContext(),
        {
          onEvent: () => undefined
        }
      );
      if (started.kind !== "started") throw new Error(`期望 started，实际 ${started.kind}`);
      started.acknowledge();
      await started.completion;
      expect(await readChapter(seed)).toMatchObject({ status: "REVIEWING", revision: 8 });
      const events = await withTenantTransaction(ctx, (db) =>
        db.eventStore.list({
          streamId,
          traceId: request.traceId,
          kind: ["chapter.generated", "chapter.status_changed", "review.auto_requested"],
          limit: 3
        })
      );
      const submission = events.toSorted((a, b) => a.streamRevision - b.streamRevision);
      expect(submission).toMatchObject([
        { kind: "chapter.generated" },
        { kind: "chapter.status_changed", payload: { from_status: "DRAFTING", to_status: "REVIEWING" } },
        { kind: "review.auto_requested", causeEventId: submission[0]?.eventId }
      ]);
      const history = await withTenantTransaction(ctx, (db) =>
        db.eventStore.list({
          entityRef: { kind: "chapter", id: chapterId },
          traceId: request.traceId,
          limit: 50
        })
      );
      expect(history.map((event) => event.eventId)).toEqual(
        expect.arrayContaining(submission.map((event) => event.eventId))
      );
      expect(history.slice(0, 5)).toMatchObject([
        { streamId, kind: "review.auto_requested" },
        { streamId, kind: "chapter.status_changed", payload: { to_status: "REVIEWING" } },
        { streamId, kind: "chapter.generated" },
        { streamId, kind: "llm.stream_completed" },
        {
          streamId,
          kind: "chapter.status_changed",
          payload: { from_draft_substate: "streaming", to_draft_substate: "done" }
        }
      ]);
      expect(history.slice(5)).toContainEqual(
        expect.objectContaining({ kind: "chapter.status_changed", streamId: `chapter:${chapterId}` })
      );
    } finally {
      await harness.service.close();
    }
  });
  it("历史审核请求跨流时在生成和 Git 写入前拒绝", async () => {
    const seed = await seedWriter();
    for (const stream of [`chapter:${seed.chapterId}`, `CHAPTER:${seed.chapterId.toUpperCase()}`]) {
      await withTenantTransaction(seed.ctx, (db) =>
        db.eventStore.append({
          tenantId: seed.ctx.tenantId,
          projectId: seed.projectId,
          kind: "review.auto_requested",
          streamId: stream,
          actorType: "system",
          entityRef: { kind: "chapter", id: seed.chapterId },
          payload: { chapter_id: seed.chapterId }
        })
      );
    }
    const harness = createHarness(seed);
    try {
      const attempt = harness.service.startGeneration(
        seed.ctx,
        requestContext(),
        command(seed),
        commandContext(),
        {
          onEvent: () => undefined
        }
      );
      await expect(attempt).rejects.toMatchObject({ code: "system.unknown" });
      expect(harness.gateway.calls).toBe(0);
      expect(harness.git.commitCalls).toBe(0);
      expect(await readChapter(seed)).toMatchObject({ status: "BACKLOG", revision: 1, gitRef: null });
    } finally {
      await harness.service.close();
    }
  });
  it("200 放行前完成 streaming CAS；成功后计量、expected-base commit、最终事务与短重放闭环", async () => {
    const seed = await seedWriter();
    const harness = createHarness(seed);
    const events: WriterGenerationEvent[] = [];
    const cmd = command(seed);
    const cmdCtx = commandContext();

    const started = await harness.service.startGeneration(seed.ctx, requestContext(), cmd, cmdCtx, {
      onEvent: (event) => {
        events.push(event);
      }
    });
    if (started.kind !== "started") throw new Error(`期望 started，实际 ${started.kind}`);

    expect(harness.gateway.calls).toBe(0);
    expect(await readChapter(seed)).toMatchObject({
      status: "DRAFTING",
      draftSubstate: "streaming",
      revision: 2,
      gitRef: null
    });

    started.acknowledge();
    await started.completion;

    const chapter = await readChapter(seed);
    expect(chapter).toMatchObject({
      status: "REVIEWING",
      draftSubstate: "done",
      revision: 4
    });
    expect(chapter?.gitRef).toMatch(/^[0-9a-f]{40}$/);
    expect(harness.gateway.calls).toBe(1);
    expect(harness.git.commitCalls).toBe(1);
    expect(harness.lease.releaseCalls).toBe(1);
    const commit = harness.git.commitInputs[0];
    expect(commit).toMatchObject({ expectedBaseGitRef: null, branch: "main" });
    if (commit === undefined) throw new Error("Writer 未提交 Git");
    expect(parseWriterCommitTrailers(commit.message)).toMatchObject({ taskId: started.taskId });
    expect(events.map((event) => event.type)).toContain("usage");
    expect(events.at(-1)).toMatchObject({
      type: "terminal",
      outcome: {
        completionStatus: "succeeded",
        chapterId: seed.chapterId,
        gitRef: chapter?.gitRef
      }
    });
    expect(await readEventKinds(seed)).toEqual(
      expect.arrayContaining([
        "chapter.status_changed",
        "llm.stream_completed",
        "chapter.generated",
        "review.auto_requested"
      ])
    );
    const persisted = await withTenantTransaction(seed.ctx, (db) =>
      db.eventStore.list({ entityRef: { kind: "chapter", id: seed.chapterId }, limit: 50 })
    );
    const startEvent = persisted.find(
      (event) => event.kind === "chapter.status_changed" && event.kindVersion === 2
    );
    const generated = persisted.find((event) => event.kind === "chapter.generated");
    const request = persisted.find((event) => event.kind === "review.auto_requested");
    expect(startEvent?.payload).toMatchObject({
      task_id: started.taskId,
      review_basis: {
        rule_id: seed.ruleId,
        rule_revision: 1,
        detailed_outline: "主人公在雨夜找到关键线索，并决定进入旧宅。",
        writing_constraints: { pov: "limited" },
        hook_design: { ending: "door_opens" },
        author_intent_ids: []
      }
    });
    expect(request).toMatchObject({
      actorType: "system",
      actorId: null,
      causeEventId: generated?.eventId,
      gitRef: chapter?.gitRef,
      payload: {
        chapter_id: seed.chapterId,
        chapter_revision: chapter?.revision,
        source: "writer_generated",
        requested_by_user_id: seed.ctx.userId,
        review_basis: { rule_id: seed.ruleId, rule_revision: 1 }
      }
    });
    const usage = events.find((event) => event.type === "usage");
    if (usage?.type !== "usage") throw new Error("fixture 未收到 usage event");
    expect((await readEventPayloads(seed, "llm.stream_completed"))[0]).toMatchObject({
      task_id: started.taskId,
      final_call_id: usage.attempt.callId,
      usage_event_ids: [usage.attempt.usageEventId],
      total_chunks: 1,
      total_tokens: 32,
      cost_microunits: 0,
      currency: "CNY",
      completion_status: "succeeded"
    });

    const replay = await harness.service.startGeneration(seed.ctx, requestContext(), cmd, cmdCtx, {
      onEvent: () => undefined
    });
    expect(replay).toMatchObject({
      kind: "terminal_replay",
      taskId: started.taskId,
      terminal: { completionStatus: "succeeded", gitRef: chapter?.gitRef }
    });
    expect(harness.gateway.calls).toBe(1);
    expect(harness.lease.acquireCalls).toBe(1);
  });

  it("必需基线超预算时不调用 provider 或 Gitea，也不推进章节", async () => {
    const seed = await seedWriter();
    const budget = 100_000;
    let nested: Record<string, unknown> = { values: Array<number>(13_500).fill(0) };
    for (let i = 0; i < 16; i++) nested = { layer: nested };
    const write = RulePatchRequestSchema.parse({ revision: 1, writing_constraints: nested });
    await client.system`update rules set writing_constraints=${JSON.stringify(write.writing_constraints)}::jsonb where id=${seed.ruleId}`;
    const key = commandContext();
    const gateway = createFakeGateway(seed, { inputBudgetTokens: budget });
    const harness = createHarness(seed, { gateway });
    await expect(
      harness.service.startGeneration(seed.ctx, requestContext(), command(seed), key, {
        onEvent: () => undefined
      })
    ).rejects.toMatchObject({
      code: "llm.gateway_circuit_tripped",
      httpStatus: 503,
      params: {
        gateway_error_code: "llm.budget_exceeded",
        input_budget_tokens: budget,
        required_tokens: expect.any(Number) as unknown
      }
    });
    const [stored] =
      await client.system`select status,response_status,response_body from idempotency_keys where idempotency_key=${key.idempotencyKey}`;
    expect(stored).toMatchObject({
      status: "failed_final",
      response_status: 503,
      response_body: { params: { gateway_error_code: "llm.budget_exceeded" } }
    });
    const onEvent = vi.fn();
    await expect(
      harness.service.startGeneration(seed.ctx, requestContext(), command(seed), key, { onEvent })
    ).resolves.toMatchObject({ kind: "http_replay", responseStatus: 503 });
    await harness.service.close();
    expect(onEvent).not.toHaveBeenCalled();
    expect(gateway.calls).toBe(0);
    expect(harness.git.readCalls).toBe(0);
    expect(harness.git.commitCalls).toBe(0);
    expect(await readChapter(seed)).toMatchObject({ status: "BACKLOG", revision: 1 });
  });

  it("任务期间 Rule 后改时，最终请求仍使用起始快照；唤醒发生在提交后且失败不覆盖成功", async () => {
    const seed = await seedWriter();
    const wakeRequests: UUIDv7[] = [];
    const logged: string[] = [];
    const gateway = createFakeGateway(seed, {
      afterUsage: () =>
        withTenantTransaction(seed.ctx, async (db) => {
          const changed = await db.rules.updateRule({
            ruleId: seed.ruleId,
            expectedRevision: 1,
            detailedOutline: "新的细纲"
          });
          if (changed === null) throw new Error("Rule 更新失败");
        })
    });
    const harness = createHarness(seed, {
      gateway,
      onAutoReviewWake: async (requestId) => {
        const persisted = await withTenantTransaction(seed.ctx, (db) =>
          db.eventStore.list({
            entityRef: { kind: "chapter", id: seed.chapterId },
            kind: "review.auto_requested",
            limit: 5
          })
        );
        expect(persisted.map((event) => event.eventId)).toContain(requestId);
        expect(await readChapter(seed)).toMatchObject({ status: "REVIEWING" });
        wakeRequests.push(requestId);
        throw new Error("wake unavailable");
      },
      onBackgroundError: (channel) => logged.push(channel)
    });
    const started = await harness.service.startGeneration(
      seed.ctx,
      requestContext(),
      command(seed),
      commandContext(),
      {
        onEvent: () => undefined
      }
    );
    if (started.kind !== "started") throw new Error("Writer 未启动");
    started.acknowledge();
    await started.completion;
    const requests = await withTenantTransaction(seed.ctx, (db) =>
      db.eventStore.list({
        entityRef: { kind: "chapter", id: seed.chapterId },
        kind: "review.auto_requested",
        limit: 5
      })
    );
    expect(requests).toHaveLength(1);
    expect(requests[0]?.payload).toMatchObject({
      review_basis: { rule_revision: 1, detailed_outline: "主人公在雨夜找到关键线索，并决定进入旧宅。" }
    });
    expect(wakeRequests).toEqual([requests[0]?.eventId]);
    expect(logged).toContain("auto_review.wake");
    expect(await readChapter(seed)).toMatchObject({ status: "REVIEWING" });
  });

  it("终态持久化在 usage/Git 之后异常时，fallback terminal 仍携带已流出的 usage_event_ids", async () => {
    const seed = await seedWriter();
    const wakeRequests: UUIDv7[] = [];
    const harness = createHarness(seed, {
      onAutoReviewWake: (id) => {
        wakeRequests.push(id);
      },
      toTerminalSnapshot: (outcome) => {
        if (outcome.completionStatus === "succeeded") {
          throw new Error("fixture: final snapshot persistence failed");
        }
        return writerTerminalOutcomeToSnapshot(outcome);
      }
    });
    const events: WriterGenerationEvent[] = [];
    const started = await harness.service.startGeneration(
      seed.ctx,
      requestContext(),
      command(seed),
      commandContext(),
      {
        onEvent: (event) => {
          events.push(event);
        }
      }
    );
    if (started.kind !== "started") throw new Error(`期望 started，实际 ${started.kind}`);
    started.acknowledge();
    await started.completion;

    const usage = events.find((event) => event.type === "usage");
    if (usage?.type !== "usage") throw new Error("fixture 未收到 usage event");
    expect(events.at(-1)).toMatchObject({
      type: "terminal",
      outcome: {
        completionStatus: "failed",
        usageEventIds: [usage.attempt.usageEventId],
        error: { errorCode: "system.unknown", retryable: true }
      }
    });
    expect(await readEventKinds(seed)).not.toContain("review.auto_requested");
    expect(wakeRequests).toEqual([]);
  });

  it("已提交 Git 的同 task 恢复在 Rule 后改时使用唯一 v2 起始快照", async () => {
    const seed = await seedWriter();
    const evidence = await seedRecoveryEvidence(seed);
    await withTenantTransaction(seed.ctx, async (db) => {
      const changed = await db.rules.updateRule({
        ruleId: seed.ruleId,
        expectedRevision: 1,
        detailedOutline: "恢复前的新细纲"
      });
      if (changed === null) throw new Error("Rule 更新失败");
    });
    const harness = createHarness(seed, { git: evidence.git });
    const recovered = await harness.service.startGeneration(
      seed.ctx,
      requestContext(),
      evidence.command,
      evidence.commandContext,
      { onEvent: () => undefined }
    );
    expect(recovered).toMatchObject({ kind: "terminal_replay", terminal: { completionStatus: "succeeded" } });
    expect(harness.gateway.calls).toBe(0);
    expect((await readEventPayloads(seed, "review.auto_requested"))[0]).toMatchObject({
      review_basis: { rule_revision: 1, detailed_outline: "主人公在雨夜找到关键线索，并决定进入旧宅。" }
    });
    const events = await withTenantTransaction(seed.ctx, (db) =>
      db.eventStore.list({
        entityRef: { kind: "chapter", id: seed.chapterId },
        kind: "chapter.status_changed",
        limit: 50
      })
    );
    expect(events.filter((event) => event.kindVersion === 2)).toHaveLength(1);
  });

  it("历史 v1 在途任务没有完整快照时 fail loud，不读取 Git 或伪造审核请求", async () => {
    const seed = await seedWriter();
    const evidence = await seedRecoveryEvidence(seed, { legacy: true });
    const harness = createHarness(seed, { git: evidence.git });
    await expect(
      harness.service.startGeneration(seed.ctx, requestContext(), evidence.command, evidence.commandContext, {
        onEvent: () => undefined
      })
    ).rejects.toMatchObject({ code: "system.unknown" });
    expect(harness.gateway.calls).toBe(0);
    expect(harness.git.readCalls).toBe(0);
    expect(await readEventKinds(seed)).not.toContain("review.auto_requested");
  });

  it.each([{ to_draft_substate: "streaming" }, {}])(
    "同 task 出现第二条损坏的 v2 起始事实时 fail loud %#",
    async (fields) => {
      const seed = await seedWriter();
      const evidence = await seedRecoveryEvidence(seed);
      await withTenantTransaction(seed.ctx, (db) =>
        db.eventStore.append({
          tenantId: seed.ctx.tenantId,
          projectId: seed.projectId,
          kind: "chapter.status_changed",
          kindVersion: 2,
          actorType: "writer",
          actorId: seed.ctx.userId,
          entityRef: { kind: "chapter", id: seed.chapterId },
          payload: { task_id: evidence.taskId, ...fields }
        })
      );
      const harness = createHarness(seed, { git: evidence.git });
      await expect(
        harness.service.startGeneration(
          seed.ctx,
          requestContext(),
          evidence.command,
          evidence.commandContext,
          { onEvent: () => undefined }
        )
      ).rejects.toMatchObject({ code: "system.unknown" });
      expect(harness.gateway.calls).toBe(0);
      expect(harness.git.readCalls).toBe(0);
      expect(await readEventKinds(seed)).not.toContain("review.auto_requested");
    }
  );

  it("Context 装配后 Rule 被并发 PATCH 时在 200/provider 前拒绝且不改变章节状态", async () => {
    const seed = await seedWriter();
    const harness = createHarness(seed, {
      afterContextSnapshot: () =>
        withTenantTransaction(seed.ctx, async (db) => {
          const updated = await db.rules.updateRule({
            ruleId: seed.ruleId,
            expectedRevision: 1,
            detailedOutline: "并发改写后的细纲"
          });
          if (updated === null) throw new Error("Rule 并发 fixture 更新失败");
        })
    });

    await expect(
      harness.service.startGeneration(seed.ctx, requestContext(), command(seed), commandContext(), {
        onEvent: () => undefined
      })
    ).rejects.toMatchObject({ code: "rule.revision_conflict" });

    expect(await readChapter(seed)).toMatchObject({
      status: "BACKLOG",
      draftSubstate: null,
      revision: 1,
      gitRef: null
    });
    expect(harness.gateway.calls).toBe(0);
    expect(harness.git.commitCalls).toBe(0);
    expect(harness.lease.releaseCalls).toBe(1);
  });

  it("Writer 起点重验 Rule 到 streaming 提交期间阻止并发 PATCH 越过快照边界", async () => {
    const seed = await seedWriter();
    const barrier = createTestBarrier();
    let ruleReads = 0;
    const wrapped: WithTenantTransaction = (ctx, fn, options) =>
      withTenantTransaction(
        ctx,
        (db) =>
          fn({
            ...db,
            rules: {
              listRules: db.rules.listRules.bind(db.rules),
              findRuleById: async (id) => {
                const rule = await db.rules.findRuleById(id);
                ruleReads += 1;
                if (ruleReads === 2) await barrier.wait();
                return rule;
              },
              lockRuleForReviewBasis: async (id) => {
                const rule = await db.rules.lockRuleForReviewBasis(id);
                ruleReads += 1;
                if (ruleReads === 2) await barrier.wait();
                return rule;
              },
              insertRule: db.rules.insertRule.bind(db.rules),
              updateRule: db.rules.updateRule.bind(db.rules)
            }
          }),
        options
      );
    const harness = createHarness(seed, { serviceWithTransaction: wrapped });
    const starting = harness.service.startGeneration(
      seed.ctx,
      requestContext(),
      command(seed),
      commandContext(),
      {
        onEvent: () => undefined
      }
    );
    let patchError: unknown;
    try {
      await barrier.entered;
      await client.system.begin(async (sql) => {
        await sql`set local lock_timeout = '150ms'`;
        await sql`update rules set detailed_outline = '并发新细纲', revision = revision + 1 where id = ${seed.ruleId}`;
      });
    } catch (error) {
      patchError = error;
    } finally {
      barrier.release();
    }
    const started = await starting;
    if (started.kind !== "started") throw new Error("Writer 未启动");
    started.acknowledge();
    await started.completion;
    expect(patchError).toMatchObject({ code: "55P03" });
    expect(harness.gateway.calls).toBe(1);
  });

  it("Context 装配窗口 Chapter revision 前进时建连前冲突，Writer 不覆盖并发状态", async () => {
    const seed = await seedWriter();
    const harness = createHarness(seed, {
      afterContextSnapshot: () =>
        withTenantTransaction(seed.ctx, async (db) => {
          const changed = await db.chapters.transitionChapterState({
            chapterId: seed.chapterId,
            fromStatus: "BACKLOG",
            fromDraftSubstate: null,
            toStatus: "REVISING",
            toDraftSubstate: null,
            expectedRevision: 1,
            expectedGitRef: null
          });
          if (changed === null) throw new Error("Chapter 并发 fixture 更新失败");
        })
    });

    await expect(
      harness.service.startGeneration(seed.ctx, requestContext(), command(seed), commandContext(), {
        onEvent: () => undefined
      })
    ).rejects.toMatchObject({ code: "chapter.revision_conflict", httpStatus: 409 });
    expect(await readChapter(seed)).toMatchObject({
      status: "REVISING",
      draftSubstate: null,
      revision: 2,
      gitRef: null
    });
    expect(harness.gateway.calls).toBe(0);
    expect(harness.git.commitCalls).toBe(0);
    expect(harness.lease.releaseCalls).toBe(1);
  });

  it("Context 建连前读取期间续租丢失 owner 时，不进入 streaming 或启动 provider", async () => {
    const seed = await seedWriter();
    const contextBarrier = createTestBarrier();
    const lease = createFakeLease();
    const harness = createHarness(seed, {
      lease,
      afterContextSnapshot: () => contextBarrier.wait()
    });
    const cmdCtx = commandContext();
    const starting = harness.service.startGeneration(seed.ctx, requestContext(), command(seed), cmdCtx, {
      onEvent: () => undefined
    });
    const rejected = expect(starting).rejects.toMatchObject({
      code: "chapter.streaming_locked",
      httpStatus: 423,
      idempotencyFinal: false
    });

    await contextBarrier.entered;
    lease.resolveRenewal({ kind: "owner_lost" });
    contextBarrier.release();
    await rejected;

    expect(await readChapter(seed)).toMatchObject({
      status: "BACKLOG",
      draftSubstate: null,
      revision: 1,
      gitRef: null
    });
    expect(harness.gateway.calls).toBe(0);
    expect(harness.git.commitCalls).toBe(0);
    expect(lease.releaseCalls).toBe(1);
    const rows = await client.system<{ status: string; error_code: string | null }[]>`
      select status, error_code from idempotency_keys
      where tenant_id = ${seed.ctx.tenantId} and idempotency_key = ${cmdCtx.idempotencyKey}
    `;
    expect(rows[0]).toEqual({ status: "failed_retryable", error_code: "chapter.streaming_locked" });
  });

  it("同 key + 同 hash 尚在 processing 时返回 409，且不读取租约或启动 provider", async () => {
    const seed = await seedWriter();
    const cmd = command(seed);
    const cmdCtx = commandContext();
    await client.system`
      insert into idempotency_keys
        (id, tenant_id, user_id, operation_type, idempotency_key, request_hash,
         operation_context, status, expires_at)
      values
        (${createUuidV7()}, ${seed.ctx.tenantId}, ${seed.ctx.userId}, 'chapter.generate',
         ${cmdCtx.idempotencyKey}, ${computeRequestHash("chapter.generate", cmd)},
         ${JSON.stringify({ v: 1, task_id: createUuidV7(), chapter_id: seed.chapterId })}::jsonb,
         'processing', now() + interval '1 hour')
    `;
    const harness = createHarness(seed);

    await expect(
      harness.service.startGeneration(seed.ctx, requestContext(), cmd, cmdCtx, {
        onEvent: () => undefined
      })
    ).rejects.toMatchObject({ code: "request.idempotency_in_progress", httpStatus: 409 });
    expect(await readChapter(seed)).toMatchObject({ status: "BACKLOG", revision: 1 });
    expect(harness.lease.acquireCalls).toBe(0);
    expect(harness.gateway.calls).toBe(0);
  });

  it("同章不同 key 遇到活租约时返回 423，章节与 provider 均不变", async () => {
    const seed = await seedWriter();
    const lease = createFakeLease({ acquireModes: ["locked"] });
    const harness = createHarness(seed, { lease });
    const cmdCtx = commandContext();

    await expect(
      harness.service.startGeneration(seed.ctx, requestContext(), command(seed), cmdCtx, {
        onEvent: () => undefined
      })
    ).rejects.toMatchObject({ code: "chapter.streaming_locked", httpStatus: 423 });
    expect(await readChapter(seed)).toMatchObject({
      status: "BACKLOG",
      draftSubstate: null,
      revision: 1
    });
    expect(lease.acquireCalls).toBe(1);
    expect(lease.releaseCalls).toBe(0);
    expect(harness.gateway.calls).toBe(0);
    const rows = await client.system<{ status: string; error_code: string | null }[]>`
      select status, error_code from idempotency_keys
      where tenant_id = ${seed.ctx.tenantId} and idempotency_key = ${cmdCtx.idempotencyKey}
    `;
    expect(rows[0]).toEqual({ status: "failed_final", error_code: "chapter.streaming_locked" });
  });

  it("Valkey acquire 不可用时 fail-closed 为 503/failed_retryable，不改变章节", async () => {
    const seed = await seedWriter();
    const lease = createFakeLease({ acquireModes: ["unavailable"] });
    const harness = createHarness(seed, { lease });
    const cmdCtx = commandContext();

    await expect(
      harness.service.startGeneration(seed.ctx, requestContext(), command(seed), cmdCtx, {
        onEvent: () => undefined
      })
    ).rejects.toMatchObject({
      code: "system.dependency_unavailable",
      httpStatus: 503,
      params: { dependency: "coordination" },
      idempotencyFinal: false
    });
    expect(await readChapter(seed)).toMatchObject({ status: "BACKLOG", revision: 1 });
    expect(harness.gateway.calls).toBe(0);
    const rows = await client.system<{ status: string; error_code: string | null }[]>`
      select status, error_code from idempotency_keys
      where tenant_id = ${seed.ctx.tenantId} and idempotency_key = ${cmdCtx.idempotencyKey}
    `;
    expect(rows[0]).toEqual({ status: "failed_retryable", error_code: "system.dependency_unavailable" });
  });

  it("acquire 后续租监督器同步启动失败时立即 compare-and-release，释放失败另行上报", async () => {
    for (const releaseFailure of [null, new Error("fixture: release unavailable")] as const) {
      const seed = await seedWriter();
      const backgroundChannels: string[] = [];
      const lease = createFakeLease({
        startRenewalFailure: new Error("fixture: renewal supervisor unavailable"),
        ...(releaseFailure === null ? {} : { releaseFailure })
      });
      const harness = createHarness(seed, {
        lease,
        onBackgroundError: (channel) => {
          backgroundChannels.push(channel);
        }
      });
      const cmdCtx = commandContext();

      await expect(
        harness.service.startGeneration(seed.ctx, requestContext(), command(seed), cmdCtx, {
          onEvent: () => undefined
        })
      ).rejects.toMatchObject({
        code: "system.dependency_unavailable",
        httpStatus: 503,
        params: { dependency: "coordination" },
        idempotencyFinal: false
      });

      expect(lease.releaseCalls).toBe(1);
      expect(backgroundChannels).toEqual(releaseFailure === null ? [] : ["writer.lease.start_release"]);
      expect(harness.gateway.calls).toBe(0);
      expect(harness.git.commitCalls).toBe(0);
      expect(await readChapter(seed)).toMatchObject({
        status: "BACKLOG",
        draftSubstate: null,
        revision: 1
      });
      const rows = await client.system<{ status: string; error_code: string | null }[]>`
        select status, error_code from idempotency_keys
        where tenant_id = ${seed.ctx.tenantId} and idempotency_key = ${cmdCtx.idempotencyKey}
      `;
      expect(rows[0]).toEqual({
        status: "failed_retryable",
        error_code: "system.dependency_unavailable"
      });
    }
  });

  it("不受支持的 model_override 在建连前稳定映射为 400 request.validation_failed", async () => {
    const seed = await seedWriter();
    const gateway = createFakeGateway(seed, {
      planFailure: { code: "llm.provider_unsupported", retryable: false }
    });
    const harness = createHarness(seed, { gateway });

    await expect(
      harness.service.startGeneration(
        seed.ctx,
        requestContext(),
        { ...command(seed), modelOverride: "missing-writer-model" },
        commandContext(),
        { onEvent: () => undefined }
      )
    ).rejects.toMatchObject({
      code: "request.validation_failed",
      httpStatus: 400,
      params: { field: "model_override" }
    });
    expect(await readChapter(seed)).toMatchObject({
      status: "BACKLOG",
      draftSubstate: null,
      revision: 1,
      gitRef: null
    });
    expect(gateway.calls).toBe(0);
    expect(harness.git.commitCalls).toBe(0);
    expect(harness.lease.releaseCalls).toBe(1);
  });

  it("L3 命中时不触碰 Gitea，冻结流内失败并原子收敛 DRAFTING.paused", async () => {
    const seed = await seedWriter();
    const blocked = {
      term: "禁词",
      category: "test_policy",
      severity: "critical" as const,
      positions: [{ start: 0, end: 2 }]
    };
    const harness = createHarness(seed, {
      safetyResult: {
        ok: false,
        severity: "critical",
        blocked_terms_count: 1,
        blocked_terms_truncated: false,
        blocked_terms: [blocked]
      }
    });
    const events: WriterGenerationEvent[] = [];
    const cmd = command(seed);
    const cmdCtx = commandContext();
    const started = await harness.service.startGeneration(seed.ctx, requestContext(), cmd, cmdCtx, {
      onEvent: (event) => {
        events.push(event);
      }
    });
    if (started.kind !== "started") throw new Error(`期望 started，实际 ${started.kind}`);
    started.acknowledge();
    await started.completion;

    expect(await readChapter(seed)).toMatchObject({
      status: "DRAFTING",
      draftSubstate: "paused",
      revision: 3,
      gitRef: null
    });
    expect(harness.git.commitCalls).toBe(0);
    expect(events.at(-1)).toMatchObject({
      type: "terminal",
      outcome: {
        completionStatus: "failed",
        error: {
          errorCode: "content_safety.generated_blocked",
          retryable: false,
          blockedTermsCount: 1,
          blockedTermsSeverity: "critical",
          blockedTermsTruncated: false,
          blockedTerms: [blocked]
        }
      }
    });
    expect(await readEventKinds(seed)).toEqual(
      expect.arrayContaining(["llm.stream_completed", "content_safety.blocked", "agent.task_failed"])
    );
    const usage = events.find((event) => event.type === "usage");
    if (usage?.type !== "usage") throw new Error("fixture 未收到 usage event");
    expect((await readEventPayloads(seed, "llm.stream_completed"))[0]).toMatchObject({
      task_id: started.taskId,
      final_call_id: usage.attempt.callId,
      usage_event_ids: [usage.attempt.usageEventId],
      total_chunks: 1,
      total_tokens: 32,
      cost_microunits: 0,
      currency: "CNY",
      completion_status: "succeeded"
    });
    expect((await readEventPayloads(seed, "content_safety.blocked"))[0]).toEqual({
      source: "commit",
      severity: "critical",
      blocked_terms_count: 1,
      blocked_terms_truncated: false,
      blocked_terms_summary: [
        {
          term_hash: sha256Hex(blocked.term),
          category: blocked.category,
          severity: blocked.severity,
          retained_occurrence_count: 1
        }
      ]
    });
    const taskFailed = requireEventPayload((await readEventPayloads(seed, "agent.task_failed"))[0]);
    expect(taskFailed).toMatchObject({
      task_id: started.taskId,
      error_code: "content_safety.generated_blocked",
      retryable: false
    });
    if (!("duration_ms" in taskFailed)) throw new Error("agent.task_failed 缺少 duration_ms");
    expect(typeof taskFailed.duration_ms).toBe("number");

    const replay = await harness.service.startGeneration(seed.ctx, requestContext(), cmd, cmdCtx, {
      onEvent: () => undefined
    });
    expect(replay).toMatchObject({
      kind: "terminal_replay",
      terminal: {
        completionStatus: "failed",
        error: {
          errorCode: "content_safety.generated_blocked",
          blockedTermsCount: 1,
          blockedTermsSeverity: "critical",
          blockedTermsTruncated: false,
          blockedTerms: [blocked]
        }
      }
    });
    expect(harness.gateway.calls).toBe(1);
  });

  it("provider 流失败时写 llm.error_occurred，并收敛 DRAFTING.paused", async () => {
    const seed = await seedWriter();
    const gateway = createFakeGateway(seed, {
      failure: { code: "llm.provider_timeout", retryable: true }
    });
    const harness = createHarness(seed, { gateway });
    const events: WriterGenerationEvent[] = [];
    const started = await harness.service.startGeneration(
      seed.ctx,
      requestContext(),
      command(seed),
      commandContext(),
      {
        onEvent: (event) => {
          events.push(event);
        }
      }
    );
    if (started.kind !== "started") throw new Error(`期望 started，实际 ${started.kind}`);
    started.acknowledge();
    await started.completion;

    expect(await readChapter(seed)).toMatchObject({
      status: "DRAFTING",
      draftSubstate: "paused",
      revision: 3,
      gitRef: null
    });
    expect(harness.git.commitCalls).toBe(0);
    expect(events.at(-1)).toMatchObject({
      type: "terminal",
      outcome: {
        completionStatus: "failed",
        error: { errorCode: "llm.provider_timeout", retryable: true }
      }
    });
    expect(await readEventKinds(seed)).toEqual(
      expect.arrayContaining(["llm.error_occurred", "agent.task_failed"])
    );
    const llmError = requireEventPayload((await readEventPayloads(seed, "llm.error_occurred"))[0]);
    expect(llmError).toMatchObject({
      task_id: started.taskId,
      attempt_no: 2,
      usage_event_ids: [],
      error_kind: "llm.provider_timeout",
      retry_count: 1,
      usage_available: false
    });
    if (!("call_id" in llmError)) throw new Error("llm.error_occurred 缺少 call_id");
    expect(typeof llmError.call_id).toBe("string");
    const taskFailed = requireEventPayload((await readEventPayloads(seed, "agent.task_failed"))[0]);
    expect(taskFailed).toMatchObject({
      task_id: started.taskId,
      error_code: "llm.provider_timeout",
      retryable: true
    });
    if (!("duration_ms" in taskFailed)) throw new Error("agent.task_failed 缺少 duration_ms");
    expect(typeof taskFailed.duration_ms).toBe("number");
  });

  it("续租 owner 丢失会中止 provider、返回 writer.lease_lost，并收敛 paused", async () => {
    const seed = await seedWriter();
    const lease = createFakeLease();
    const gateway = createFakeGateway(seed, { waitForAbort: true });
    const harness = createHarness(seed, { gateway, lease });
    const events: WriterGenerationEvent[] = [];
    const started = await harness.service.startGeneration(
      seed.ctx,
      requestContext(),
      command(seed),
      commandContext(),
      {
        onEvent: (event) => {
          events.push(event);
        }
      }
    );
    if (started.kind !== "started") throw new Error(`期望 started，实际 ${started.kind}`);
    started.acknowledge();
    await gateway.started;
    lease.resolveRenewal({ kind: "owner_lost" });
    await started.completion;

    expect(await readChapter(seed)).toMatchObject({
      status: "DRAFTING",
      draftSubstate: "paused",
      revision: 3,
      gitRef: null
    });
    expect(harness.git.commitCalls).toBe(0);
    expect(events.at(-1)).toMatchObject({
      type: "terminal",
      outcome: {
        completionStatus: "failed",
        error: { errorCode: "writer.lease_lost", retryable: true }
      }
    });
  });

  it("进程级任务取消经 execution signal 收敛 done.cancelled 与 DRAFTING.paused", async () => {
    const seed = await seedWriter();
    const gateway = createFakeGateway(seed, { waitForAbort: true });
    const harness = createHarness(seed, { gateway });
    const events: WriterGenerationEvent[] = [];
    const started = await harness.service.startGeneration(
      seed.ctx,
      requestContext(),
      command(seed),
      commandContext(),
      {
        onEvent: (event) => {
          events.push(event);
        }
      }
    );
    if (started.kind !== "started") throw new Error(`期望 started，实际 ${started.kind}`);
    started.acknowledge();
    await gateway.started;
    await harness.service.close();
    await started.completion;

    expect(await readChapter(seed)).toMatchObject({
      status: "DRAFTING",
      draftSubstate: "paused",
      revision: 3,
      gitRef: null
    });
    expect(harness.git.commitCalls).toBe(0);
    expect(events.at(-1)).toMatchObject({
      type: "terminal",
      outcome: { completionStatus: "cancelled" }
    });
  });

  it("streaming transition 后尚未 acknowledge 时 close，仍收敛 done.cancelled 而非 system.unknown", async () => {
    const seed = await seedWriter();
    const harness = createHarness(seed);
    const events: WriterGenerationEvent[] = [];
    const cmdCtx = commandContext();
    const started = await harness.service.startGeneration(seed.ctx, requestContext(), command(seed), cmdCtx, {
      onEvent: (event) => {
        events.push(event);
      }
    });
    if (started.kind !== "started") throw new Error(`期望 started，实际 ${started.kind}`);

    await harness.service.close();
    await started.completion;

    expect(harness.gateway.calls).toBe(0);
    expect(harness.git.commitCalls).toBe(0);
    expect(harness.lease.releaseCalls).toBe(1);
    expect(await readChapter(seed)).toMatchObject({
      status: "DRAFTING",
      draftSubstate: "paused",
      revision: 3,
      gitRef: null
    });
    expect(events.at(-1)).toMatchObject({
      type: "terminal",
      outcome: { completionStatus: "cancelled", usageEventIds: [] }
    });
    const rows = await client.system<{ status: string; error_code: string | null }[]>`
      select status, error_code from idempotency_keys
      where tenant_id = ${seed.ctx.tenantId} and idempotency_key = ${cmdCtx.idempotencyKey}
    `;
    expect(rows[0]).toEqual({ status: "failed_final", error_code: "llm.cancelled" });
  });

  it("ack/progress observer 跨过租约有效期时在 provider 前重读 owner 并阻止重复计费", async () => {
    const seed = await seedWriter();
    const observerBarrier = createTestBarrier();
    const lease = createFakeLease();
    const harness = createHarness(seed, { lease });
    const events: WriterGenerationEvent[] = [];
    const started = await harness.service.startGeneration(
      seed.ctx,
      requestContext(),
      command(seed),
      commandContext(),
      {
        onEvent: (event) => {
          events.push(event);
          if (event.type !== "progress" || event.stage !== "assembling_context") return;
          lease.setOwner(false);
          return observerBarrier.wait();
        }
      }
    );
    if (started.kind !== "started") throw new Error(`期望 started，实际 ${started.kind}`);
    started.acknowledge();

    await observerBarrier.entered;
    expect(harness.gateway.calls).toBe(0);
    observerBarrier.release();
    await started.completion;

    expect(lease.ownerCheckCalls).toBeGreaterThanOrEqual(2);
    expect(harness.gateway.calls).toBe(0);
    expect(harness.git.commitCalls).toBe(0);
    expect(await readChapter(seed)).toMatchObject({
      status: "DRAFTING",
      draftSubstate: "paused",
      revision: 3,
      gitRef: null
    });
    expect(events.at(-1)).toMatchObject({
      type: "terminal",
      outcome: {
        completionStatus: "failed",
        usageEventIds: [],
        error: { errorCode: "writer.lease_lost", retryable: true }
      }
    });
  });

  it("provider 已完成但安全检查尚未返回时 close，Git 写前重新检查 signal 并取消", async () => {
    const seed = await seedWriter();
    let enterSafety: (() => void) | undefined;
    const safetyEntered = new Promise<void>((resolve) => {
      enterSafety = resolve;
    });
    const harness = createHarness(seed, {
      safetyCheck: async (_text, _source, options) => {
        enterSafety?.();
        const signal = options?.executionSignal;
        if (signal === undefined) throw new Error("Writer 未向 ContentSafety 传播 execution signal");
        await new Promise<void>((_resolve, reject) => {
          if (signal.aborted) {
            reject(abortedSignalError(signal));
            return;
          }
          signal.addEventListener(
            "abort",
            () => {
              reject(abortedSignalError(signal));
            },
            { once: true }
          );
        });
        return { ok: true, blocked_terms: [] };
      }
    });
    const events: WriterGenerationEvent[] = [];
    const started = await harness.service.startGeneration(
      seed.ctx,
      requestContext(),
      command(seed),
      commandContext(),
      {
        onEvent: (event) => {
          events.push(event);
        }
      }
    );
    if (started.kind !== "started") throw new Error(`期望 started，实际 ${started.kind}`);
    started.acknowledge();
    await safetyEntered;
    await harness.service.close();
    await started.completion;

    const usage = events.find((event) => event.type === "usage");
    if (usage?.type !== "usage") throw new Error("fixture 未收到 usage event");
    expect(harness.git.commitCalls).toBe(0);
    expect(await readChapter(seed)).toMatchObject({
      status: "DRAFTING",
      draftSubstate: "paused",
      revision: 3,
      gitRef: null
    });
    expect(events.at(-1)).toMatchObject({
      type: "terminal",
      outcome: {
        completionStatus: "cancelled",
        usageEventIds: [usage.attempt.usageEventId]
      }
    });
  });

  it("Context source 阻塞时 close 通过同一 execution signal 终止建连前任务", async () => {
    const seed = await seedWriter();
    const contextEntered = createTestBarrier();
    const harness = createHarness(seed, {
      afterContextSnapshot: async (signal) => {
        await contextEntered.wait();
        if (signal === undefined) throw new Error("Writer 未向 Context 传播 execution signal");
        await new Promise<void>((_resolve, reject) => {
          if (signal.aborted) {
            reject(abortedSignalError(signal));
            return;
          }
          signal.addEventListener(
            "abort",
            () => {
              reject(abortedSignalError(signal));
            },
            { once: true }
          );
        });
      }
    });
    const starting = harness.service.startGeneration(
      seed.ctx,
      requestContext(),
      command(seed),
      commandContext(),
      { onEvent: () => undefined }
    );
    const startupSettled = starting.then(
      () => "resolved" as const,
      () => "rejected" as const
    );

    await contextEntered.entered;
    contextEntered.release();
    await harness.service.close();

    expect(await startupSettled).toBe("rejected");
    expect(harness.gateway.calls).toBe(0);
    expect(harness.git.commitCalls).toBe(0);
    expect(harness.lease.releaseCalls).toBe(1);
    expect(await readChapter(seed)).toMatchObject({
      status: "BACKLOG",
      draftSubstate: null,
      revision: 1,
      gitRef: null
    });
  });

  it("Gitea commit 阻塞时 close 中止请求并按外部结果不明路径暂停供同 key 恢复", async () => {
    const seed = await seedWriter();
    const commitEntered = createTestBarrier();
    const git = createFakeGit({
      beforeCommit: async (_callNo, signal) => {
        await commitEntered.wait();
        if (signal === undefined) throw new Error("Writer 未向 Gitea commit 传播 execution signal");
        await new Promise<void>((_resolve, reject) => {
          if (signal.aborted) {
            reject(abortedSignalError(signal));
            return;
          }
          signal.addEventListener(
            "abort",
            () => {
              reject(abortedSignalError(signal));
            },
            { once: true }
          );
        });
      }
    });
    const harness = createHarness(seed, { git });
    const events: WriterGenerationEvent[] = [];
    const cmdCtx = commandContext();
    const started = await harness.service.startGeneration(seed.ctx, requestContext(), command(seed), cmdCtx, {
      onEvent: (event) => void events.push(event)
    });
    if (started.kind !== "started") throw new Error(`期望 started，实际 ${started.kind}`);
    started.acknowledge();

    await commitEntered.entered;
    commitEntered.release();
    await harness.service.close();
    await started.completion;

    expect(git.commitCalls).toBe(1);
    expect(harness.lease.releaseCalls).toBe(1);
    expect(await readChapter(seed)).toMatchObject({
      status: "DRAFTING",
      draftSubstate: "paused",
      gitRef: null
    });
    expect(events.at(-1)).toMatchObject({
      type: "terminal",
      outcome: { completionStatus: "cancelled" }
    });
    const idempotency = await client.system<{ status: string; error_code: string | null }[]>`
      select status, error_code from idempotency_keys
      where tenant_id = ${seed.ctx.tenantId} and idempotency_key = ${cmdCtx.idempotencyKey}
    `;
    expect(idempotency[0]).toEqual({ status: "failed_retryable", error_code: "llm.cancelled" });
  });

  it("output_prepared 后 Git 调用前 owner 已过期时，以实时 owner 检查阻止外部写", async () => {
    const seed = await seedWriter();
    const gitBarrier = createTestBarrier();
    const lease = createFakeLease({
      beforeOwnerCheck: async () => {
        if ((await readEventKinds(seed)).includes("writer.output_prepared")) await gitBarrier.wait();
      }
    });
    const harness = createHarness(seed, { lease });
    const events: WriterGenerationEvent[] = [];
    const started = await harness.service.startGeneration(
      seed.ctx,
      requestContext(),
      command(seed),
      commandContext(),
      {
        onEvent: (event) => {
          events.push(event);
        }
      }
    );
    if (started.kind !== "started") throw new Error(`期望 started，实际 ${started.kind}`);
    started.acknowledge();
    await gitBarrier.entered;
    expect(harness.git.commitCalls).toBe(0);
    lease.setOwner(false);
    gitBarrier.release();
    await started.completion;

    expect(lease.ownerCheckCalls).toBeGreaterThanOrEqual(4);
    expect(harness.git.commitCalls).toBe(0);
    expect(await readChapter(seed)).toMatchObject({
      status: "DRAFTING",
      draftSubstate: "paused",
      revision: 3,
      gitRef: null
    });
    expect(events.at(-1)).toMatchObject({
      type: "terminal",
      outcome: {
        completionStatus: "failed",
        error: { errorCode: "writer.lease_lost", retryable: true }
      }
    });
  });

  it.each(["canonical", "historical"] as const)(
    "新 key 接管 %s 流上的 orphan 并审计旧 task_id",
    async (stream) => {
      const seed = await seedWriter();
      const oldTaskId = createUuidV7();
      const streaming = await seedStreamingEvidence(
        seed,
        oldTaskId,
        false,
        stream === "historical" ? `CHAPTER:${seed.chapterId.toUpperCase()}` : undefined
      );
      const harness = createHarness(seed);
      try {
        const started = await harness.service.startGeneration(
          seed.ctx,
          requestContext(),
          command(seed, streaming.revision),
          commandContext(),
          { onEvent: () => undefined }
        );
        if (started.kind !== "started") throw new Error(`期望 started，实际 ${started.kind}`);

        expect(await readChapter(seed)).toMatchObject({
          status: "DRAFTING",
          draftSubstate: "streaming",
          revision: 4
        });
        const preProviderEvents = await withTenantTransaction(seed.ctx, (db) =>
          db.eventStore.list({
            entityRef: { kind: "chapter", id: seed.chapterId },
            kind: "chapter.status_changed",
            limit: 10
          })
        );
        const expired = preProviderEvents.find((event) => {
          const payload = event.payload;
          return (
            typeof payload === "object" &&
            payload !== null &&
            "reason" in payload &&
            payload.reason === "lease_expired"
          );
        });
        expect(expired?.actorType).toBe("writer");
        expect(expired?.payload).toMatchObject({ task_id: oldTaskId, reason: "lease_expired" });

        started.acknowledge();
        await started.completion;
        expect(await readChapter(seed)).toMatchObject({ status: "REVIEWING", revision: 6 });
        expect(harness.gateway.calls).toBe(1);
      } finally {
        await harness.service.close();
      }
    }
  );

  it("新 key 发现 orphan 的 Gitea 已前进时不改状态、不调用 provider", async () => {
    const seed = await seedWriter();
    const oldTaskId = createUuidV7();
    const streaming = await seedStreamingEvidence(seed, oldTaskId);
    const git = createFakeGit();
    git.setCommitted("其它任务已经提交的正文", "c".repeat(40), "[other] draft");
    const harness = createHarness(seed, { git });

    await expect(
      harness.service.startGeneration(
        seed.ctx,
        requestContext(),
        command(seed, streaming.revision),
        commandContext(),
        { onEvent: () => undefined }
      )
    ).rejects.toMatchObject({
      code: "chapter.git_ref_conflict",
      httpStatus: 409,
      params: {
        chapter_id: seed.chapterId,
        expected_git_ref: null,
        actual_git_ref: "c".repeat(40)
      }
    });
    expect(await readChapter(seed)).toMatchObject({
      status: "DRAFTING",
      draftSubstate: "streaming",
      revision: streaming.revision,
      gitRef: null
    });
    expect(harness.gateway.calls).toBe(0);
    expect(git.commitCalls).toBe(0);
    expect(harness.lease.releaseCalls).toBe(1);
  });

  it("Gitea expected-base 竞争拒绝迟到 holder 覆盖新正文，并把旧任务收敛 paused", async () => {
    const seed = await seedWriter();
    const git = createFakeGit();
    const externalSha = "d".repeat(40);
    const gateway = createFakeGateway(seed, {
      afterUsage: () => {
        git.setCommitted("并发任务已写入的新正文", externalSha, "[other] newer draft");
        return Promise.resolve();
      }
    });
    const harness = createHarness(seed, { gateway, git });
    const events: WriterGenerationEvent[] = [];
    const started = await harness.service.startGeneration(
      seed.ctx,
      requestContext(),
      command(seed),
      commandContext(),
      {
        onEvent: (event) => {
          events.push(event);
        }
      }
    );
    if (started.kind !== "started") throw new Error(`期望 started，实际 ${started.kind}`);
    started.acknowledge();
    await started.completion;

    expect(events.at(-1)).toMatchObject({
      type: "terminal",
      outcome: {
        completionStatus: "failed",
        error: {
          errorCode: "chapter.git_ref_conflict",
          params: {
            chapter_id: seed.chapterId,
            expected_git_ref: null,
            actual_git_ref: externalSha
          },
          retryable: false
        }
      }
    });
    expect(await readChapter(seed)).toMatchObject({
      status: "DRAFTING",
      draftSubstate: "paused",
      revision: 3,
      gitRef: null
    });
    const current = await git.getFile(`repos/${seed.projectId}`, "chapters/chapter-00001.md", "main");
    expect(current).toMatchObject({ content: "并发任务已写入的新正文", lastCommitSha: externalSha });
    expect(git.commitCalls).toBe(1);
  });

  it("Git in-flight 丢租约后不做最终 PG，recovered commit 建连前再次丢租约也不误完成", async () => {
    const seed = await seedWriter();
    const gitBarrier = createTestBarrier();
    const recoveryBarrier = createTestBarrier();
    const git = createFakeGit({
      afterCommit: () => gitBarrier.wait(),
      beforeListCommits: () => recoveryBarrier.wait()
    });
    const lease = createFakeLease();
    const harness = createHarness(seed, { git, lease });
    const cmd = {
      ...command(seed),
      chapterId: seed.chapterId.toUpperCase(),
      ruleId: seed.ruleId.toUpperCase()
    };
    const cmdCtx = commandContext();
    const firstEvents: WriterGenerationEvent[] = [];
    const first = await harness.service.startGeneration(seed.ctx, requestContext(), cmd, cmdCtx, {
      onEvent: (event) => {
        firstEvents.push(event);
      }
    });
    if (first.kind !== "started") throw new Error(`期望 started，实际 ${first.kind}`);
    first.acknowledge();

    await gitBarrier.entered;
    lease.resolveRenewal({ kind: "owner_lost" });
    gitBarrier.release();
    await first.completion;

    expect(git.commitCalls).toBe(1);
    expect(await readChapter(seed)).toMatchObject({
      status: "DRAFTING",
      draftSubstate: "paused",
      revision: 3,
      gitRef: null
    });
    expect(firstEvents.at(-1)).toMatchObject({
      type: "terminal",
      outcome: {
        completionStatus: "failed",
        error: { errorCode: "writer.lease_lost", retryable: true }
      }
    });
    const afterGit = await client.system<{ status: string; error_code: string | null }[]>`
      select status, error_code from idempotency_keys
      where tenant_id = ${seed.ctx.tenantId} and idempotency_key = ${cmdCtx.idempotencyKey}
    `;
    expect(afterGit[0]).toEqual({ status: "failed_retryable", error_code: "writer.lease_lost" });

    const recovering = harness.service.startGeneration(seed.ctx, requestContext(), cmd, cmdCtx, {
      onEvent: () => undefined
    });
    const recoveryRejected = expect(recovering).rejects.toMatchObject({
      code: "chapter.streaming_locked",
      idempotencyFinal: false
    });
    await recoveryBarrier.entered;
    lease.resolveRenewal({ kind: "owner_lost" });
    recoveryBarrier.release();
    await recoveryRejected;

    expect(harness.gateway.calls).toBe(1);
    expect(git.commitCalls).toBe(1);
    expect(await readChapter(seed)).toMatchObject({
      status: "DRAFTING",
      draftSubstate: "paused",
      revision: 3,
      gitRef: null
    });
    const afterRecoveryLoss = await client.system<{ status: string; error_code: string | null }[]>`
      select status, error_code from idempotency_keys
      where tenant_id = ${seed.ctx.tenantId} and idempotency_key = ${cmdCtx.idempotencyKey}
    `;
    expect(afterRecoveryLoss[0]).toEqual({
      status: "failed_retryable",
      error_code: "chapter.streaming_locked"
    });

    const recovered = await harness.service.startGeneration(seed.ctx, requestContext(), cmd, cmdCtx, {
      onEvent: () => undefined
    });
    expect(recovered).toMatchObject({
      kind: "terminal_replay",
      taskId: first.taskId,
      terminal: { completionStatus: "succeeded" }
    });
    expect(harness.gateway.calls).toBe(1);
    expect(git.commitCalls).toBe(1);
    expect(await readChapter(seed)).toMatchObject({
      status: "REVIEWING",
      draftSubstate: "done",
      revision: 6
    });
  });

  it.each([
    {
      caseName: "owner token 已丢失",
      ownerCheckModes: ["owned", "owner_lost"],
      expectedCode: "chapter.streaming_locked",
      expectedStatus: 423,
      expectedAuditCode: "writer.lease_lost"
    },
    {
      caseName: "协调依赖不可用",
      ownerCheckModes: ["owned", "unavailable"],
      expectedCode: "system.dependency_unavailable",
      expectedStatus: 503,
      expectedAuditCode: "system.dependency_unavailable"
    }
  ] as const)(
    "recovered commit 在 transition 后遇到$caseName时暂停章节并返回稳定建连前错误",
    async ({ ownerCheckModes, expectedCode, expectedStatus, expectedAuditCode }) => {
      const seed = await seedWriter();
      const evidence = await seedRecoveryEvidence(seed);
      const lease = createFakeLease({ ownerCheckModes });
      const harness = createHarness(seed, { git: evidence.git, lease });

      await expect(
        harness.service.startGeneration(
          seed.ctx,
          requestContext(),
          evidence.command,
          evidence.commandContext,
          { onEvent: () => undefined }
        )
      ).rejects.toMatchObject({
        code: expectedCode,
        httpStatus: expectedStatus,
        idempotencyFinal: false
      });

      expect(lease.ownerCheckCalls).toBe(2);
      expect(lease.releaseCalls).toBe(1);
      expect(harness.gateway.calls).toBe(0);
      expect(evidence.git.commitCalls).toBe(0);
      expect(await readChapter(seed)).toMatchObject({
        status: "DRAFTING",
        draftSubstate: "paused",
        revision: 5,
        gitRef: null
      });
      const idempotency = await client.system<
        { status: string; response_status: number | null; error_code: string | null }[]
      >`
        select status, response_status, error_code from idempotency_keys
        where tenant_id = ${seed.ctx.tenantId}
          and idempotency_key = ${evidence.commandContext.idempotencyKey}
      `;
      expect(idempotency[0]).toEqual({
        status: "failed_retryable",
        response_status: expectedStatus,
        error_code: expectedCode
      });
      const chapterEvents = await withTenantTransaction(seed.ctx, (db) =>
        db.eventStore.list({ entityRef: { kind: "chapter", id: seed.chapterId }, limit: 50 })
      );
      expect(chapterEvents.find((event) => event.kind === "agent.task_failed")?.payload).toMatchObject({
        task_id: evidence.taskId,
        completion_status: "failed",
        error_code: expectedAuditCode
      });
    }
  );

  it("recovered commit 在 transition 后遇到 shutdown 时暂停并返回 done.cancelled", async () => {
    const seed = await seedWriter();
    const evidence = await seedRecoveryEvidence(seed);
    const ownerBarrier = createTestBarrier();
    const lease = createFakeLease({
      beforeOwnerCheck: (callNo) => (callNo === 2 ? ownerBarrier.wait() : Promise.resolve())
    });
    const harness = createHarness(seed, { git: evidence.git, lease });

    const starting = harness.service.startGeneration(
      seed.ctx,
      requestContext(),
      evidence.command,
      evidence.commandContext,
      { onEvent: () => undefined }
    );
    await ownerBarrier.entered;
    const closing = harness.service.close();
    ownerBarrier.release();

    await expect(starting).resolves.toMatchObject({
      kind: "terminal_replay",
      taskId: evidence.taskId,
      terminal: { completionStatus: "cancelled" }
    });
    await closing;

    expect(lease.ownerCheckCalls).toBe(2);
    expect(lease.releaseCalls).toBe(1);
    expect(harness.gateway.calls).toBe(0);
    expect(evidence.git.commitCalls).toBe(0);
    expect(await readChapter(seed)).toMatchObject({
      status: "DRAFTING",
      draftSubstate: "paused",
      revision: 5,
      gitRef: null
    });
    const idempotency = await client.system<{ status: string; error_code: string | null }[]>`
      select status, error_code from idempotency_keys
      where tenant_id = ${seed.ctx.tenantId}
        and idempotency_key = ${evidence.commandContext.idempotencyKey}
    `;
    expect(idempotency[0]).toEqual({ status: "failed_retryable", error_code: "llm.cancelled" });
  });

  it("failed_retryable 已可 reclaim 但旧任务尚未 release 时，同 key 的 423 仍保持可重试", async () => {
    const seed = await seedWriter();
    const releaseBarrier = createTestBarrier();
    const lease = createFakeLease({
      acquireModes: ["acquired", "locked", "acquired"],
      beforeRelease: (callNo) => (callNo === 1 ? releaseBarrier.wait() : Promise.resolve())
    });
    const git = createFakeGit({
      beforeCommit: (callNo) =>
        callNo === 1 ? Promise.reject(new Error("fixture: transient Gitea failure")) : Promise.resolve()
    });
    const harness = createHarness(seed, { git, lease });
    const cmd = command(seed);
    const cmdCtx = commandContext();
    const first = await harness.service.startGeneration(seed.ctx, requestContext(), cmd, cmdCtx, {
      onEvent: () => undefined
    });
    if (first.kind !== "started") throw new Error(`期望 started，实际 ${first.kind}`);
    first.acknowledge();

    await releaseBarrier.entered;
    await expect(
      harness.service.startGeneration(seed.ctx, requestContext(), cmd, cmdCtx, {
        onEvent: () => undefined
      })
    ).rejects.toMatchObject({
      code: "chapter.streaming_locked",
      httpStatus: 423,
      idempotencyFinal: false
    });
    const contended = await client.system<{ status: string; error_code: string | null }[]>`
      select status, error_code from idempotency_keys
      where tenant_id = ${seed.ctx.tenantId} and idempotency_key = ${cmdCtx.idempotencyKey}
    `;
    expect(contended[0]).toEqual({
      status: "failed_retryable",
      error_code: "chapter.streaming_locked"
    });

    releaseBarrier.release();
    await first.completion;
    const retried = await harness.service.startGeneration(seed.ctx, requestContext(), cmd, cmdCtx, {
      onEvent: () => undefined
    });
    if (retried.kind !== "started") throw new Error(`期望 started，实际 ${retried.kind}`);
    expect(retried.taskId).toBe(first.taskId);
    retried.acknowledge();
    await retried.completion;

    expect(harness.gateway.calls).toBe(2);
    expect(git.commitCalls).toBe(2);
    expect(await readChapter(seed)).toMatchObject({
      status: "REVIEWING",
      draftSubstate: "done"
    });
  });

  it("同 key 在 Gitea 重试前后产生的全部 usage 都进入成功终态与 stream_completed 聚合", async () => {
    const seed = await seedWriter();
    const git = createFakeGit({
      beforeCommit: (callNo) =>
        callNo === 1 ? Promise.reject(new Error("fixture: transient Gitea failure")) : Promise.resolve()
    });
    const gateway = createFakeGateway(seed, { costMicrounits: 7 });
    const harness = createHarness(seed, { gateway, git });
    const cmd = command(seed);
    const cmdCtx = commandContext();
    const firstEvents: WriterGenerationEvent[] = [];
    const first = await harness.service.startGeneration(seed.ctx, requestContext(), cmd, cmdCtx, {
      onEvent: (event) => {
        firstEvents.push(event);
      }
    });
    if (first.kind !== "started") throw new Error(`期望 started，实际 ${first.kind}`);
    first.acknowledge();
    await first.completion;
    expect(firstEvents.at(-1)).toMatchObject({
      type: "terminal",
      outcome: {
        completionStatus: "failed",
        error: { errorCode: "gitea.unavailable", retryable: true }
      }
    });

    const secondEvents: WriterGenerationEvent[] = [];
    const second = await harness.service.startGeneration(seed.ctx, requestContext(), cmd, cmdCtx, {
      onEvent: (event) => {
        secondEvents.push(event);
      }
    });
    if (second.kind !== "started") throw new Error(`期望 started，实际 ${second.kind}`);
    expect(second.taskId).toBe(first.taskId);
    second.acknowledge();
    await second.completion;

    const usageRows = await withTenantTransaction(seed.ctx, (db) =>
      db.usage.listTaskUsage(first.taskId, seed.chapterId)
    );
    expect(usageRows).toHaveLength(2);
    const usageEventIds = usageRows.map((row) => row.id);
    expect(secondEvents.at(-1)).toMatchObject({
      type: "terminal",
      outcome: {
        completionStatus: "succeeded",
        usageEventIds
      }
    });
    const chapterEvents = await withTenantTransaction(seed.ctx, (db) =>
      db.eventStore.list({ entityRef: { kind: "chapter", id: seed.chapterId }, limit: 50 })
    );
    const completed = chapterEvents.find((event) => event.kind === "llm.stream_completed");
    expect(completed?.payload).toMatchObject({
      task_id: first.taskId,
      usage_event_ids: usageEventIds,
      completion_status: "succeeded",
      total_chunks: 1,
      total_tokens: 64,
      cost_microunits: 14,
      currency: "CNY"
    });
    expect(gateway.calls).toBe(2);
    expect(git.commitCalls).toBe(2);
  });

  it("同 task 已用 5 条 metered attempt 时预留最坏容量并冻结旧 key，新 key 预算重新开始", async () => {
    const seed = await seedWriter();
    const git = createFakeGit({
      beforeCommit: (callNo) =>
        callNo <= 5 ? Promise.reject(new Error("fixture: persistent Gitea failure")) : Promise.resolve()
    });
    const gateway = createFakeGateway(seed);
    const harness = createHarness(seed, { gateway, git });
    const originalCommand = command(seed);
    const originalContext = commandContext();
    let taskId: UUIDv7 | null = null;

    for (let run = 1; run <= 5; run += 1) {
      const attempt = await harness.service.startGeneration(
        seed.ctx,
        requestContext(),
        originalCommand,
        originalContext,
        { onEvent: () => undefined }
      );
      if (attempt.kind !== "started") throw new Error(`第 ${run} 次期望 started，实际 ${attempt.kind}`);
      taskId ??= attempt.taskId;
      expect(attempt.taskId).toBe(taskId);
      attempt.acknowledge();
      await attempt.completion;
    }

    if (taskId === null) throw new Error("Writer retry budget fixture 缺 taskId");
    const persistedTaskId = taskId;
    const taskUsage = await withTenantTransaction(seed.ctx, (db) =>
      db.usage.listTaskUsage(persistedTaskId, seed.chapterId)
    );
    expect(taskUsage).toHaveLength(5);
    expect(gateway.calls).toBe(5);
    expect(git.commitCalls).toBe(5);

    await expect(
      harness.service.startGeneration(seed.ctx, requestContext(), originalCommand, originalContext, {
        onEvent: () => undefined
      })
    ).rejects.toMatchObject({
      code: "llm.gateway_circuit_tripped",
      httpStatus: 503,
      idempotencyFinal: true,
      params: {
        scope: "task",
        metered_attempts_used: 5,
        metered_attempt_limit: 6
      }
    });
    expect(gateway.calls).toBe(5);
    expect(git.commitCalls).toBe(5);
    expect(await readChapter(seed)).toMatchObject({ status: "DRAFTING", draftSubstate: "paused" });

    const frozen = await client.system<{ status: string; error_code: string | null }[]>`
      select status, error_code from idempotency_keys
      where tenant_id = ${seed.ctx.tenantId} and idempotency_key = ${originalContext.idempotencyKey}
    `;
    expect(frozen[0]).toEqual({ status: "failed_final", error_code: "llm.gateway_circuit_tripped" });
    await expect(
      harness.service.startGeneration(seed.ctx, requestContext(), originalCommand, originalContext, {
        onEvent: () => undefined
      })
    ).resolves.toMatchObject({
      kind: "http_replay",
      responseStatus: 503,
      responseBody: {
        error_code: "llm.gateway_circuit_tripped",
        params: { scope: "task", metered_attempts_used: 5, metered_attempt_limit: 6 }
      }
    });

    const paused = await readChapter(seed);
    if (paused === null) throw new Error("Writer retry budget fixture chapter 丢失");
    const fresh = await harness.service.startGeneration(
      seed.ctx,
      requestContext(),
      command(seed, paused.revision),
      commandContext(),
      { onEvent: () => undefined }
    );
    if (fresh.kind !== "started") throw new Error(`新 key 期望 started，实际 ${fresh.kind}`);
    fresh.acknowledge();
    await fresh.completion;

    expect(gateway.calls).toBe(6);
    expect(git.commitCalls).toBe(6);
    expect(await readChapter(seed)).toMatchObject({ status: "REVIEWING", draftSubstate: "done" });
  });

  it("Gitea 已成功而最终 PG CAS 冲突时保持 failed_retryable，同 key 精确恢复且不重复生成/commit", async () => {
    const seed = await seedWriter();
    let injected = false;
    const git = createFakeGit({
      afterCommit: async () => {
        if (injected) return;
        injected = true;
        await client.system`
          update chapters set revision = revision + 1, updated_at = now()
          where id = ${seed.chapterId} and tenant_id = ${seed.ctx.tenantId}
        `;
      }
    });
    const harness = createHarness(seed, { git });
    const cmd = command(seed);
    const cmdCtx = commandContext();
    const firstEvents: WriterGenerationEvent[] = [];
    const first = await harness.service.startGeneration(seed.ctx, requestContext(), cmd, cmdCtx, {
      onEvent: (event) => {
        firstEvents.push(event);
      }
    });
    if (first.kind !== "started") throw new Error(`期望 started，实际 ${first.kind}`);
    first.acknowledge();
    await first.completion;

    expect(firstEvents.at(-1)).toMatchObject({
      type: "terminal",
      outcome: {
        completionStatus: "failed",
        error: { errorCode: "chapter.revision_conflict", retryable: false }
      }
    });
    expect(await readChapter(seed)).toMatchObject({
      status: "DRAFTING",
      draftSubstate: "streaming",
      revision: 3,
      gitRef: null
    });
    const afterConflict = await client.system<{ status: string }[]>`
      select status from idempotency_keys
      where tenant_id = ${seed.ctx.tenantId} and idempotency_key = ${cmdCtx.idempotencyKey}
    `;
    expect(afterConflict[0]?.status).toBe("failed_retryable");
    await withTenantTransaction(seed.ctx, async (db) => {
      for (let i = 0; i < 201; i++)
        await db.eventStore.append({
          tenantId: seed.ctx.tenantId,
          projectId: seed.projectId,
          entityRef: { kind: "chapter", id: seed.chapterId },
          kind: "chapter.status_changed",
          actorType: "writer",
          actorId: seed.ctx.userId,
          payload: { task_id: first.taskId, to_draft_substate: "paused" }
        });
    });

    const recovered = await harness.service.startGeneration(seed.ctx, requestContext(), cmd, cmdCtx, {
      onEvent: () => undefined
    });
    expect(recovered).toMatchObject({
      kind: "terminal_replay",
      taskId: first.taskId,
      terminal: { completionStatus: "succeeded" }
    });
    expect(harness.gateway.calls).toBe(1);
    expect(git.commitCalls).toBe(1);
    expect(await readChapter(seed)).toMatchObject({
      status: "REVIEWING",
      draftSubstate: "done",
      revision: 5
    });
    const afterRecovery = await client.system<{ status: string }[]>`
      select status from idempotency_keys
      where tenant_id = ${seed.ctx.tenantId} and idempotency_key = ${cmdCtx.idempotencyKey}
    `;
    expect(afterRecovery[0]?.status).toBe("succeeded");
  });

  it("正文无变化复用旧 SHA 时以 output_prepared 证明 task，同 key 恢复不重复调用 provider", async () => {
    const seed = await seedWriter();
    const content = "雨水沿着门楣落下，他握紧线索推开旧宅大门。";
    const baseSha = "c".repeat(40);
    await client.system`
      update chapters
      set status = 'REVISING', git_ref = ${baseSha}, updated_at = now()
      where id = ${seed.chapterId} and tenant_id = ${seed.ctx.tenantId}
    `;
    await withTenantTransaction(seed.ctx, (db) =>
      db.chapterVersions.insertVersion({
        id: createUuidV7(),
        tenantId: seed.ctx.tenantId,
        projectId: seed.projectId,
        chapterId: seed.chapterId,
        gitRef: baseSha,
        source: "author",
        note: null,
        createdByUserId: seed.ctx.userId
      })
    );

    let injected = false;
    const git = createFakeGit({
      afterCommit: async () => {
        if (injected) return;
        injected = true;
        await client.system`
          update chapters set revision = revision + 1, updated_at = now()
          where id = ${seed.chapterId} and tenant_id = ${seed.ctx.tenantId}
        `;
      }
    });
    git.setCommitted(content, baseSha, "[author] existing chapter body");
    const gateway = createFakeGateway(seed, { content, costMicrounits: 9 });
    const harness = createHarness(seed, { gateway, git });
    const cmd = command(seed);
    const cmdCtx = commandContext();
    const firstEvents: WriterGenerationEvent[] = [];
    const first = await harness.service.startGeneration(seed.ctx, requestContext(), cmd, cmdCtx, {
      onEvent: (event) => {
        firstEvents.push(event);
      }
    });
    if (first.kind !== "started") throw new Error(`期望 started，实际 ${first.kind}`);
    first.acknowledge();
    await first.completion;

    const usageRows = await withTenantTransaction(seed.ctx, (db) =>
      db.usage.listTaskUsage(first.taskId, seed.chapterId)
    );
    const usageEventIds = usageRows.map((row) => row.id);
    expect(firstEvents.at(-1)).toMatchObject({
      type: "terminal",
      outcome: {
        completionStatus: "failed",
        usageEventIds,
        error: { errorCode: "chapter.revision_conflict", retryable: false }
      }
    });
    expect(await readChapter(seed)).toMatchObject({
      status: "DRAFTING",
      draftSubstate: "streaming",
      revision: 3,
      gitRef: baseSha
    });
    const checkpoints = await withTenantTransaction(seed.ctx, (db) =>
      db.eventStore.list({
        entityRef: { kind: "chapter", id: seed.chapterId },
        kind: "writer.output_prepared",
        limit: 10
      })
    );
    expect(checkpoints).toHaveLength(1);
    expect(checkpoints[0]?.payload).toEqual({
      task_id: first.taskId,
      chapter_id: seed.chapterId,
      base_git_ref: baseSha,
      content_hash: sha256Hex(content),
      final_call_id: usageRows.at(-1)?.callId,
      usage_event_ids: usageEventIds,
      total_chunks: 1
    });
    expect(gateway.calls).toBe(1);
    expect(git.commitCalls).toBe(1);

    const recovered = await harness.service.startGeneration(seed.ctx, requestContext(), cmd, cmdCtx, {
      onEvent: () => undefined
    });
    expect(recovered).toMatchObject({
      kind: "terminal_replay",
      taskId: first.taskId,
      terminal: {
        completionStatus: "succeeded",
        gitRef: baseSha,
        usageEventIds
      }
    });
    expect(gateway.calls).toBe(1);
    expect(git.commitCalls).toBe(1);
    expect(await readChapter(seed)).toMatchObject({
      status: "REVIEWING",
      draftSubstate: "done",
      revision: 5,
      gitRef: baseSha
    });
    const afterRecovery = await client.system<{ status: string }[]>`
      select status from idempotency_keys
      where tenant_id = ${seed.ctx.tenantId} and idempotency_key = ${cmdCtx.idempotencyKey}
    `;
    expect(afterRecovery[0]?.status).toBe("succeeded");
  });

  it("同 key 已耗尽 6 条 usage 预算时仍优先以 task trailer 恢复 Git，不再调用 provider", async () => {
    const seed = await seedWriter();
    const taskId = createUuidV7();
    await seedStreamingEvidence(seed, taskId);
    const content = "已由旧进程生成并提交的完整正文。";
    const contentHash = sha256Hex(content);
    const sha = "b".repeat(40);
    const message = [
      "[writer] draft: chapter 1",
      "",
      `NM-Task-Id: ${taskId}`,
      `NM-Content-SHA256: ${contentHash}`
    ].join("\n");
    const git = createFakeGit();
    git.setCommitted(content, sha, message);
    const usageEventIds = await withTenantTransaction(seed.ctx, async (db) => {
      for (let attempt = 1; attempt <= 6; attempt += 1) {
        const callId = createUuidV7();
        await db.usage.appendUsageEvent({
          tenantId: seed.ctx.tenantId,
          userId: seed.ctx.userId,
          projectId: seed.projectId,
          chapterId: seed.chapterId,
          callId,
          taskId,
          taskKind: "writer_chapter_draft",
          provider: "mock_writer",
          modelRequested: MODEL,
          modelUsed: MODEL,
          status: "succeeded",
          isByok: false,
          inputTokens: 10,
          outputTokens: 8,
          cacheHitTokens: 0,
          cacheCreationTokens: 0,
          costMicrounits: attempt,
          currency: "CNY",
          traceId: createUuidV7(),
          errorCode: null,
          periodMonth: "2026-08-01"
        });
      }
      // PostgreSQL now() 在同一事务内固定，六条流水可能拥有相同 occurred_at；恢复契约以
      // occurred_at + id 为唯一稳定顺序，fixture 必须从 Repository 回读，不能把插入顺序冒充 journal 顺序。
      const usageJournal = await db.usage.listTaskUsage(taskId, seed.chapterId);
      const finalUsage = usageJournal.at(-1);
      if (usageJournal.length !== 6 || finalUsage === undefined) {
        throw new Error("Writer recovery fixture 缺少完整 usage journal");
      }
      const orderedUsageEventIds = usageJournal.map((usage) => usage.id);
      await db.eventStore.append({
        tenantId: seed.ctx.tenantId,
        projectId: seed.projectId,
        kind: "writer.output_prepared",
        actorType: "writer",
        actorId: seed.ctx.userId,
        entityRef: { kind: "chapter", id: seed.chapterId },
        payload: {
          task_id: taskId,
          chapter_id: seed.chapterId,
          base_git_ref: null,
          content_hash: contentHash,
          final_call_id: finalUsage.callId,
          usage_event_ids: orderedUsageEventIds,
          total_chunks: 1
        },
        traceId: createUuidV7()
      });
      return orderedUsageEventIds;
    });
    const cmd = command(seed);
    const cmdCtx = commandContext();
    await client.system`
      insert into idempotency_keys
        (id, tenant_id, user_id, operation_type, idempotency_key, request_hash,
         operation_context, status, response_status, response_body, error_code, expires_at)
      values
        (${createUuidV7()}, ${seed.ctx.tenantId}, ${seed.ctx.userId}, 'chapter.generate',
         ${cmdCtx.idempotencyKey}, ${computeRequestHash("chapter.generate", cmd)},
         ${JSON.stringify({ v: 1, task_id: taskId, chapter_id: seed.chapterId })}::jsonb,
         'failed_retryable', 503, ${JSON.stringify({ error_code: "gitea.unavailable", params: {} })}::jsonb,
         'gitea.unavailable', now() + interval '1 hour')
    `;
    const harness = createHarness(seed, { git });

    const recovered = await harness.service.startGeneration(seed.ctx, requestContext(), cmd, cmdCtx, {
      onEvent: () => undefined
    });

    expect(recovered).toMatchObject({
      kind: "terminal_replay",
      taskId,
      terminal: {
        completionStatus: "succeeded",
        gitRef: sha,
        usageEventIds
      }
    });
    expect(harness.gateway.calls).toBe(0);
    expect(git.commitCalls).toBe(0);
    expect(await readChapter(seed)).toMatchObject({
      status: "REVIEWING",
      draftSubstate: "done",
      gitRef: sha,
      revision: 4
    });
    const idempotency = await client.system<{ status: string; resource_id: string | null }[]>`
      select status, resource_id from idempotency_keys
      where tenant_id = ${seed.ctx.tenantId} and idempotency_key = ${cmdCtx.idempotencyKey}
    `;
    expect(idempotency[0]).toEqual({ status: "succeeded", resource_id: seed.chapterId });
  });
});

describe("整章生成与作者编辑、确认的并发裁决", () => {
  const waitForBlockedBackend = (hold: postgres.TransactionSql, first = 0) =>
    vi.waitFor(
      async () => {
        const [r] = await hold<{ pid: number }[]>`select pid from pg_locks where not granted
        and (pg_backend_pid()=any(pg_blocking_pids(pid)) or ${first}=any(pg_blocking_pids(pid))) and pid<>${first}`;
        if (!r) throw new Error("业务事务还未排队");
        return r.pid;
      },
      { interval: 10, timeout: 1200 }
    );

  async function setup(status = "BACKLOG", failure?: FakeGatewayOptions["failure"], git = createFakeGit()) {
    const editor = await openAuthorFixture();
    const x = await materialBook(editor);
    const seed = {
      ctx: x.w,
      projectId: x.w.project,
      volumeId: x.w.volume,
      ruleId: x.ids.chapter_plan,
      chapterId: x.ids.manuscript
    };
    const { chapterId, ruleId } = seed;
    await editor.sql`update chapters set status=${status} where id=${chapterId}`;
    const usage = createTestBarrier();
    const gateway = createFakeGateway(seed, {
      afterUsage: () => usage.wait(),
      beforeFailure: () => usage.wait(),
      ...(failure ? { failure } : {})
    });
    const h = createHarness(seed, { gateway, git });
    const api = await openAuthorFixture(undefined, h.service);
    const key = commandContext().idempotencyKey;
    const generate = (revision = 1, requestKey = key, selectedRule = ruleId) =>
      api.request(
        x.w,
        x.chapterPath + "/generate",
        { chapter_revision: revision, rule_id: selectedRule, rule_revision: 1 },
        requestKey
      );
    const save = (text: string) => x.write("manuscript", 1, text);
    const savePaused = () =>
      editor.request(
        x.w,
        x.chapterPath + "/draft",
        {
          draft_revision: 1,
          chapter_revision: 3,
          base_git_ref: null,
          draft_content_temp: "改由我写",
          draft_session_id: x.session,
          client_updated_at: new Date().toISOString()
        },
        undefined,
        "PATCH"
      );
    const counts = async () => ({
      calls: gateway.calls,
      writes: h.git.commitCalls,
      ...(
        await editor.sql`select
      (select count(*)::int from event_store where project_id=${seed.projectId} and actor_type='writer') writer_events,
      (select count(*)::int from llm_usage_events where chapter_id=${chapterId}) usage,
      (select count(*)::int from chapter_versions where chapter_id=${chapterId}) versions,
      (select count(*)::int from event_store where project_id=${seed.projectId} and kind='review.auto_requested') reviews`
      )[0]
    });
    return {
      editor,
      x,
      seed,
      h,
      generate,
      save,
      savePaused,
      usage,
      counts,
      close: async () => {
        usage.release();
        await h.service.close();
        await Promise.all([editor.close(), api.close()]);
      }
    };
  }
  const denied = { status: 409, body: { error_code: "chapter.invalid_transition" } };
  const idle = { calls: 0, writes: 0, writer_events: 0, usage: 0, versions: 0, reviews: 0 };
  async function verifyAssignmentConflict(
    a: Awaited<ReturnType<typeof setup>>,
    response: Awaited<ReturnType<typeof a.generate>>,
    beforeGit: boolean
  ) {
    const { git } = a.h;
    const { w } = a.x;
    expect(response.status).toBe(200);
    const live = WriterSseChunkSchema.array().parse(response.body);
    const usage = live.find((chunk) => chunk.type === "usage");
    if (!usage) throw new Error("没有模型用量");
    const {
      task_id,
      payload: { call_id, usage_event_id }
    } = usage;
    const failed = [
      {
        type: "error",
        task_id,
        payload: { error_code: "rule.not_found", params: { rule_id: a.seed.ruleId }, retryable: false }
      },
      {
        type: "done",
        task_id,
        payload: {
          completion_status: "failed",
          chapter_id: a.seed.chapterId,
          usage_event_ids: [usage_event_id]
        }
      }
    ];
    expect(live.slice(-2)).toMatchObject(failed);
    expect(await a.generate()).toMatchObject({
      status: 200,
      body: [{ type: "progress", task_id }, ...failed]
    });
    expect(await a.counts()).toMatchObject({
      calls: 1,
      usage: 1,
      writes: beforeGit ? 0 : 1,
      versions: 0,
      reviews: 0
    });
    const paused = await readChapter(a.seed);
    expect(paused).toMatchObject({
      status: "DRAFTING",
      draftSubstate: "paused",
      revision: 3,
      gitRef: null,
      currentVersionId: null
    });
    if (!paused) throw new Error("原章不可见");
    const content = live
      .filter((chunk) => chunk.type === "content")
      .map((chunk) => chunk.payload.text)
      .join("");
    expect(content).not.toBe("");
    const file = await git.getFile(w.project, paused.filePath, "main");
    if (beforeGit) expect(file).toBeNull();
    else {
      const commit = git.commitInputs[0];
      if (!file || !commit) throw new Error("已写入的 Git 证据丢失");
      expect(file.content).toBe(content);
      expect(commit).toMatchObject({
        gitRepoPath: w.project,
        filePath: paused.filePath,
        expectedBaseGitRef: null
      });
      expect(parseWriterCommitTrailers(commit.message)).toEqual({
        taskId: task_id,
        contentHash: sha256Hex(file.content)
      });
    }
    expect(await readEventPayloads(a.seed, "writer.output_prepared")).toMatchObject(
      beforeGit
        ? []
        : [
            {
              task_id,
              chapter_id: a.seed.chapterId,
              base_git_ref: null,
              content_hash: sha256Hex(content),
              final_call_id: call_id,
              usage_event_ids: [usage_event_id]
            }
          ]
    );
    const failures = await a.editor.sql`select git_ref, payload from event_store
      where project_id=${w.project} and kind='agent.task_failed'`;
    expect(failures).toMatchObject([
      {
        git_ref: file?.lastCommitSha ?? null,
        payload: { task_id, error_code: "rule.not_found", retryable: false }
      }
    ]);
    expect(await readEventKinds(a.seed)).not.toContain("chapter.generated");
    expect([a.h.lease.acquireCalls, a.h.lease.releaseCalls]).toEqual([1, 1]);
    return paused;
  }

  it.each([
    { paused: false, duringGit: false, otherChapter: true },
    { paused: false, duringGit: true, otherChapter: false },
    { paused: true, duringGit: false, otherChapter: false },
    { paused: true, duringGit: true, otherChapter: true }
  ])("同键重领遇到改绑，校验 Git 后终止且只记一次失败 %#", async ({ paused, duringGit, otherChapter }) => {
    const confirm = vi.fn<() => Promise<void>>();
    const git = createFakeGit({
      beforeListCommits: async () => {
        if (duringGit) await confirm();
      }
    });
    const a = await setup("BACKLOG", undefined, git);
    const { w } = a.x;
    a.usage.release();
    try {
      const other = otherChapter
        ? await a.editor.request(
            w,
            w.p + "/chapters",
            { chapter_number: 2, title: "次章", volume_id: w.volume },
            "chapter.create:" + createUuidV7()
          )
        : await a.editor.request(
            w,
            w.p + "/rules",
            { chapter_number: 2, detailed_outline: "另一个安排", volume_id: w.volume },
            "rule.create:" + createUuidV7()
          );
      expect(other.status).toBe(201);
      const { taskId, commandContext } = await seedRecoveryEvidence(a.seed, { paused, git });
      const ruleId = otherChapter ? a.seed.ruleId : idOf(other.body);
      confirm.mockImplementation(async () => {
        const response = await a.editor.request(
          w,
          w.p + "/materials/chapter_plan/" + ruleId + "/confirmations",
          {
            revision: 1,
            chapter_id: otherChapter ? idOf(other.body) : a.seed.chapterId,
            chapter_revision: otherChapter ? 1 : paused ? 3 : 2
          },
          "material.confirm:" + createUuidV7()
        );
        expect(response.status).toBe(201);
      });
      if (!duringGit) {
        await confirm();
        // 新键不能借旧任务的起点越过首次选用检查。
        expect(await a.generate()).toMatchObject({ status: 404, body: { error_code: "rule.not_found" } });
        expect(git.readCalls).toBe(0);
      }
      const resume = () => a.generate(1, commandContext.idempotencyKey);
      const first = await resume();
      expect(confirm).toHaveBeenCalledTimes(1);
      expect(first.status).toBe(200);
      const chunks = WriterSseChunkSchema.array().parse(first.body);
      expect(chunks.slice(-2)).toMatchObject([
        {
          type: "error",
          task_id: taskId,
          payload: { error_code: "rule.not_found", params: { rule_id: a.seed.ruleId }, retryable: false }
        },
        {
          type: "done",
          task_id: taskId,
          payload: { completion_status: "failed", usage_event_ids: [expect.any(String)] }
        }
      ]);
      expect((await resume()).body).toMatchObject([
        { type: "progress" },
        ...chunks.slice(-2).map(({ type, payload }) => ({ type, payload }))
      ]);
      expect(await readChapter(a.seed)).toMatchObject({
        draftSubstate: "paused",
        revision: 3,
        gitRef: null,
        currentVersionId: null
      });
      expect(await a.counts()).toMatchObject({ calls: 0, writes: 0, usage: 1, versions: 0, reviews: 0 });
      expect(
        await a.editor
          .sql`select git_ref,payload from event_store where project_id=${w.project} and kind='agent.task_failed'`
      ).toMatchObject([
        {
          git_ref: "d".repeat(40),
          payload: { task_id: taskId, error_code: "rule.not_found", retryable: false }
        }
      ]);
      expect(
        await a.editor
          .sql`select status from idempotency_keys where tenant_id=${w.tenantId} and idempotency_key=${commandContext.idempotencyKey}`
      ).toEqual([{ status: "failed_final" }]);
      expect([git.readCalls, a.h.lease.acquireCalls, a.h.lease.releaseCalls]).toEqual([1, 1, 1]);
      expect((await a.savePaused()).status).toBe(422);
    } finally {
      await a.close();
    }
  });

  it("写 Git 前临时失败已暂停，改绑重领不得破坏原有的手改依据", async () => {
    const a = await setup();
    const { w } = a.x;
    const first = createHarness(a.seed, {
      safetyCheck: () => Promise.reject(new Error("提交前检查暂时不可用"))
    });
    const key = commandContext();
    a.usage.release();
    try {
      const started = await first.service.startGeneration(w, requestContext(), command(a.seed), key, {
        onEvent: () => undefined
      });
      if (started.kind !== "started") throw new Error("首轮未进入生成");
      started.acknowledge();
      await started.completion;
      expect(first.git.commitCalls).toBe(0);
      expect(await readChapter(a.seed)).toMatchObject({ draftSubstate: "paused", revision: 3 });
      const failures = await readEventPayloads(a.seed, "agent.task_failed");
      expect(failures).toMatchObject([{ task_id: started.taskId, retryable: true }]);
      const other = await a.editor.request(
        w,
        w.p + "/chapters",
        { chapter_number: 2, title: "次章", volume_id: w.volume },
        "chapter.create:" + createUuidV7()
      );
      const confirm = await a.editor.request(
        w,
        w.p + "/materials/chapter_plan/" + a.seed.ruleId + "/confirmations",
        { revision: 1, chapter_id: idOf(other.body), chapter_revision: 1 },
        "material.confirm:" + createUuidV7()
      );
      expect(confirm.status).toBe(201);
      const result = await a.generate(1, key.idempotencyKey);
      expect(WriterSseChunkSchema.array().parse(result.body).slice(-2)).toMatchObject([
        { type: "error", payload: { error_code: "rule.not_found", retryable: false } },
        { type: "done", payload: { completion_status: "failed" } }
      ]);
      expect((await a.savePaused()).status).toBe(200);
      expect(await readEventPayloads(a.seed, "agent.task_failed")).toEqual(failures);
      expect(await a.counts()).toMatchObject({ calls: 0, writes: 0, usage: 1, versions: 0, reviews: 0 });
    } finally {
      await first.service.close();
      await a.close();
    }
  });

  it.each(["未准备", "其他提交"] as const)(
    "改绑重领遇到%s，不得把未核实的文件记为本次提交",
    async (stage) => {
      const a = await setup();
      const { w } = a.x;
      a.usage.release();
      try {
        const { taskId, commandContext, git } = await seedRecoveryEvidence(a.seed, {
          paused: false,
          prepared: stage !== "未准备",
          git: a.h.git
        });
        const other = await a.editor.request(
          w,
          w.p + "/chapters",
          { chapter_number: 2, title: "次章", volume_id: w.volume },
          "chapter.create:" + createUuidV7()
        );
        expect(
          (
            await a.editor.request(
              w,
              w.p + "/materials/chapter_plan/" + a.seed.ruleId + "/confirmations",
              { revision: 1, chapter_id: idOf(other.body), chapter_revision: 1 },
              "material.confirm:" + createUuidV7()
            )
          ).status
        ).toBe(201);
        if (stage === "其他提交") git.setCommitted("另一份", "e".repeat(40), "另一份提交");
        const response = await a.generate(1, commandContext.idempotencyKey);
        const failures = await a.editor
          .sql`select git_ref,payload from event_store where project_id=${w.project} and kind='agent.task_failed'`;
        if (stage === "未准备") {
          expect(response.status).toBe(200);
          expect(WriterSseChunkSchema.array().parse(response.body).slice(-2)).toMatchObject([
            { type: "error", payload: { error_code: "rule.not_found", retryable: false } },
            { type: "done", payload: { completion_status: "failed" } }
          ]);
          expect(failures).toMatchObject([
            { git_ref: null, payload: { task_id: taskId, error_code: "rule.not_found" } }
          ]);
          expect((await a.savePaused()).status).toBe(200);
        } else {
          expect(response).toMatchObject({ status: 409, body: { error_code: "chapter.git_ref_conflict" } });
          expect(failures).toHaveLength(0);
        }
        expect(await a.counts()).toMatchObject({ calls: 0, writes: 0, usage: 1, versions: 0, reviews: 0 });
      } finally {
        await a.close();
      }
    }
  );

  const phases = [
    { phase: "模型返回前", beforeGit: true, queue: false },
    { phase: "确认与准备事务同时排队", beforeGit: true, queue: true },
    { phase: "Git 写入后", beforeGit: false, queue: false },
    { phase: "确认与最终事务同时排队", beforeGit: false, queue: true }
  ];
  it.each(
    phases.flatMap((phase) => ["安排确认给别章", "原章确认其他安排"].map((change) => ({ ...phase, change })))
  )("生成期间关联竞争：$phase，$change", async ({ beforeGit, queue, change }) => {
    const committed = createTestBarrier();
    const git = createFakeGit({ afterCommit: () => committed.wait() });
    const a = await setup("BACKLOG", undefined, git);
    const { w } = a.x;
    const otherChapter = change === "安排确认给别章";
    let run: ReturnType<typeof a.generate> | undefined;
    let confirmation: ReturnType<typeof a.editor.request> | undefined;
    try {
      const other = otherChapter
        ? await a.editor.request(
            w,
            w.p + "/chapters",
            { chapter_number: 2, title: "次章", volume_id: w.volume },
            "chapter.create:" + createUuidV7()
          )
        : await a.editor.request(
            w,
            w.p + "/rules",
            { volume_id: w.volume, chapter_number: 2, detailed_outline: "另一份安排" },
            "rule.create:" + createUuidV7()
          );
      expect(other.status).toBe(201);
      const chapterId = otherChapter ? idOf(other.body) : a.seed.chapterId;
      const ruleId = otherChapter ? a.seed.ruleId : idOf(other.body);
      const barrier = beforeGit ? a.usage : committed;
      if (beforeGit) committed.release();
      else a.usage.release();
      run = a.generate();
      await Promise.race([
        barrier.entered,
        run.then(() => {
          throw Error("未到达生成屏障");
        })
      ]);
      // 第二个窗口用独立 HTTP 会话入口提交确认。生成期间不应持有数据库锁等待模型或 Git。
      const confirm = () =>
        a.editor.request(
          w,
          w.p + "/materials/chapter_plan/" + ruleId + "/confirmations",
          { revision: 1, chapter_id: chapterId, chapter_revision: otherChapter ? 1 : 2 },
          "material.confirm:" + createUuidV7()
        );
      if (queue) {
        await a.editor.sql.begin(async (hold) => {
          await hold`select id from projects where id=${w.project} for update`;
          confirmation = confirm();
          const first = await waitForBlockedBackend(hold);
          barrier.release();
          expect(await waitForBlockedBackend(hold, first)).not.toBe(first);
        });
      } else {
        confirmation = confirm();
        await confirmation;
        expect(await readChapter(a.seed)).toMatchObject({ revision: 2, draftSubstate: "streaming" });
        barrier.release();
      }
      expect(await confirmation).toMatchObject({
        status: 201,
        body: { data: { chapter_id: chapterId, material_id: ruleId } }
      });
      const paused = await verifyAssignmentConflict(a, await run, beforeGit);
      if (beforeGit) {
        expect((await a.savePaused()).status).toBe(200);
        expect(await readChapter(a.seed)).toMatchObject({ draftContentTemp: "改由我写", draftRevision: 2 });
      } else {
        expect(await a.savePaused()).toMatchObject({
          status: 422,
          body: { error_code: "chapter.edit_not_allowed" }
        });
        if (!otherChapter) {
          expect(await a.generate(3, commandContext().idempotencyKey, ruleId)).toMatchObject({
            status: 409,
            body: { error_code: "chapter.git_ref_conflict" }
          });
        }
        expect(await readChapter(a.seed)).toEqual(paused);
      }
      expect(await a.counts()).toMatchObject({
        calls: 1,
        writes: beforeGit ? 0 : 1,
        usage: 1,
        versions: 0,
        reviews: 0
      });
    } finally {
      a.usage.release();
      committed.release();
      await Promise.allSettled([run, confirmation]);
      await a.close();
    }
  });
  it("最终事务等目录锁期间失去租约，保留 Git 证据且只能由同键恢复", async () => {
    const committed = createTestBarrier();
    let execution: AbortSignal | undefined;
    const git = createFakeGit({
      beforeCommit: (_n, signal) => {
        execution = signal;
        return Promise.resolve();
      },
      afterCommit: () => committed.wait()
    });
    const a = await setup("BACKLOG", undefined, git);
    a.usage.release();
    const run = a.generate();
    try {
      await Promise.race([
        committed.entered,
        run.then(() => {
          throw Error("未到达 Git 屏障");
        })
      ]);
      await a.editor.sql.begin(async (hold) => {
        await hold`select id from projects where id=${a.seed.projectId} for update`;
        committed.release();
        await waitForBlockedBackend(hold);
        a.h.lease.resolveRenewal({ kind: "owner_lost" });
        await vi.waitUntil(() => execution?.aborted, { interval: 10, timeout: 1000 });
      });
      const live = WriterSseChunkSchema.array().parse((await run).body);
      expect(live.slice(-2)).toMatchObject([
        { type: "error", payload: { error_code: "writer.lease_lost", retryable: true } },
        { type: "done", payload: { completion_status: "failed" } }
      ]);
      expect(await readChapter(a.seed)).toMatchObject({
        status: "DRAFTING",
        draftSubstate: "paused",
        gitRef: null
      });
      expect(await a.counts()).toMatchObject({ calls: 1, writes: 1, usage: 1, versions: 0, reviews: 0 });
      const replay = WriterSseChunkSchema.array().parse((await a.generate()).body);
      expect(replay.at(-1)).toMatchObject({
        task_id: live.at(-1)?.task_id,
        payload: { completion_status: "succeeded" }
      });
      expect(await readChapter(a.seed)).toMatchObject({ status: "REVIEWING" });
      expect(await a.counts()).toMatchObject({ calls: 1, writes: 1, usage: 1, versions: 1, reviews: 1 });
    } finally {
      committed.release();
      await Promise.allSettled([run]);
      await a.close();
    }
  });

  it("生成期间确认同一对章和安排后改文，仍按任务开始时的安排送审", async () => {
    const a = await setup();
    const { w } = a.x;
    const run = a.generate();
    try {
      await Promise.race([
        a.usage.entered,
        run.then(() => {
          throw Error("未到达模型屏障");
        })
      ]);
      const confirmed = await a.editor.request(
        w,
        w.p + "/materials/chapter_plan/" + a.seed.ruleId + "/confirmations",
        { revision: 1, chapter_id: a.seed.chapterId, chapter_revision: 2 },
        "material.confirm:" + createUuidV7()
      );
      expect(confirmed.status).toBe(201);
      expect((await a.x.write("chapter_plan", 1, "新安排")).status).toBe(200);
      a.usage.release();
      expect((await run).status).toBe(200);
      expect(await readChapter(a.seed)).toMatchObject({ status: "REVIEWING" });
      expect(await a.counts()).toMatchObject({ calls: 1, usage: 1, writes: 1, versions: 1, reviews: 1 });
      expect(await readEventPayloads(a.seed, "review.auto_requested")).toMatchObject([
        {
          review_basis: { rule_id: a.seed.ruleId, rule_revision: 1, detailed_outline: originalText }
        }
      ]);
    } finally {
      a.usage.release();
      await Promise.allSettled([run]);
      await a.close();
    }
  });
  it.each([
    ["BACKLOG", ""],
    ["BACKLOG", "留下的初稿"],
    ["REVISING", "退回后手改"]
  ] as const)("%s 首读已有工作稿 %s，重放也不拿租约或读外部文件", async (status, text) => {
    const a = await setup(status);
    a.usage.release();
    try {
      expect((await a.save(text)).status).toBe(200);
      expect(await a.generate()).toMatchObject(denied);
      expect(await a.generate()).toMatchObject(denied);
      expect(await a.counts()).toEqual(idle);
      expect([a.h.lease.acquireCalls, a.h.git.readCalls]).toEqual([0, 0]);
      expect(await readChapter(a.seed)).toMatchObject({
        status,
        revision: 1,
        draftRevision: 2,
        draftContentTemp: text
      });
    } finally {
      await a.close();
    }
  });
  it("生成明确失败后改写，原请求和新生成都不能再覆盖工作稿", async () => {
    const a = await setup("BACKLOG", { code: "llm.provider_timeout", retryable: true });
    const run = a.generate();
    try {
      await Promise.race([a.usage.entered, run]);
      await a.editor.sql.begin(async (hold) => {
        await hold`select id from projects where id=${a.seed.projectId} for update`;
        a.usage.release();
        await waitForBlockedBackend(hold);
        expect(
          await hold`select id from chapters where id=${a.seed.chapterId} for update skip locked`
        ).toHaveLength(1);
      });
      expect((await run).status).toBe(200);
      expect(await readChapter(a.seed)).toMatchObject({
        status: "DRAFTING",
        draftSubstate: "paused",
        revision: 3
      });
      const before = await a.counts();
      expect(before).toMatchObject({ calls: 1, writes: 0, versions: 0, reviews: 0 });
      const r = await a.savePaused();
      expect(r.status).toBe(200);
      expect(await a.generate(3, commandContext().idempotencyKey)).toMatchObject(denied);
      const [terminal] = await readEventPayloads(a.seed, "agent.task_failed");
      const task = requireEventPayload(terminal);
      if (!("task_id" in task)) throw Error("缺少失败记录");
      expect(await a.generate()).toMatchObject({
        status: 200,
        body: [
          { type: "progress", task_id: task.task_id, payload: { stage: "completed" } },
          { type: "error", task_id: task.task_id, payload: { error_code: "llm.provider_timeout" } },
          { type: "done", task_id: task.task_id, payload: { completion_status: "failed" } }
        ]
      });
      expect(await a.counts()).toEqual(before);
      expect(await readChapter(a.seed)).toMatchObject({
        status: "DRAFTING",
        draftSubstate: "paused",
        revision: 3,
        draftRevision: 2,
        draftContentTemp: "改由我写",
        gitRef: null
      });
    } finally {
      a.usage.release();
      await Promise.allSettled([run]);
      await a.close();
    }
  });
  it.each(["先存空稿", "先存正文", "先生成"] as const)("双连接排队 %s，失败方不改先到版本", async (order) => {
    const a = await setup(),
      first = order === "先生成",
      text = order === "先存空稿" ? "" : "雨夜未归。";
    let write: ReturnType<typeof a.save> | undefined, run: ReturnType<typeof a.generate> | undefined;
    try {
      await a.editor.sql.begin(async (hold) => {
        // 仲裁连接先持行锁。两个 HTTP 请求各自在业务事务里真实等待后才放行。
        await hold`select id from chapters where id=${a.seed.chapterId} for update`;
        if (first) run = a.generate();
        else write = a.save(text);
        const one = await waitForBlockedBackend(hold);
        if (first) write = a.save(text);
        else run = a.generate();
        const two = await waitForBlockedBackend(hold, one);
        expect(one).not.toBe(two);
      });
      if (!run || !write) throw Error("缺少竞争请求");
      if (!first) {
        expect((await write).status).toBe(200);
        a.usage.release();
        expect(await run).toMatchObject(denied);
        expect(await a.generate()).toMatchObject(denied);
        expect(await a.counts()).toEqual(idle);
        expect(await readChapter(a.seed)).toMatchObject({
          status: "BACKLOG",
          revision: 1,
          draftRevision: 2,
          draftContentTemp: text,
          gitRef: null
        });
        return;
      }
      await Promise.race([
        a.usage.entered,
        run.then(() => {
          throw Error("未进入模型屏障");
        })
      ]);
      expect(await write).toMatchObject({ status: 422, body: { error_code: "chapter.edit_not_allowed" } });
      expect(await readChapter(a.seed)).toMatchObject({
        status: "DRAFTING",
        draftSubstate: "streaming",
        draftRevision: 1,
        draftContentTemp: null
      });
      expect(await a.counts()).toMatchObject({ calls: 1, writes: 0, versions: 0, reviews: 0 });
      a.usage.release();
      expect((await run).status).toBe(200);
      expect((await a.generate()).status).toBe(200);
      expect(await a.counts()).toMatchObject({ calls: 1, writes: 1, usage: 1, versions: 1, reviews: 1 });
      expect(await readChapter(a.seed)).toMatchObject({
        status: "REVIEWING",
        draftRevision: 1,
        draftContentTemp: null
      });
    } finally {
      a.usage.release();
      await Promise.allSettled([write, run]);
      await a.close();
    }
  });
});
