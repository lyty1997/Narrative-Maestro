/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：组装 API 服务的数据库、领域服务与外部依赖容器。
 */

/**
 * 组合根：启动期把 core 的 PG 客户端 / 事务 helper / service 装配好，注入给 createApp。
 * 这是 apps/api 唯一碰 DB / Valkey 连接与 Gitea 配置的地方——handler / middleware 只拿装配好的 service。
 *
 * A.08 接线点：project/chapter service 在此装配，并把 apps/api 的 wire mapper 注入作 toSnapshot
 * （core 不 import wire DTO，由边界注入序列化器，使幂等快照与路由出参用同一份映射）。
 * gitRepoProvisioner 注入真 GiteaClient（A.11）；loadGiteaConfigFromEnv 缺 token 即启动期 fail-fast。
 */
import {
  buildSystemDb,
  buildTenantDb,
  createAuthService,
  createAutoReviewCoordinator,
  createAutoReviewScanPool,
  createAutoReviewSettlementPool,
  createChapterService,
  createCliService,
  type CliService,
  createChapterStreamLeaseService,
  createContextOrchestrator,
  createDbClient,
  createDirectorContextSource,
  createDirectorMainTurnLeaseService,
  createDirectorSideAnchorReader,
  createDirectorSideAuditPort,
  createDirectorSideContextSource,
  createDirectorSideService,
  createDirectorSideThreadStore,
  createDirectorSideTurnLeaseService,
  createDirectorService,
  createGiteaClient,
  createIdempotentUnitOfWork,
  createPgTransactions,
  createOutlineService,
  createProjectService,
  createReviewerContextSource,
  createReviewerService,
  createMaterialService,
  createRuleService,
  createValkeyClient,
  createWriterContextSource,
  createWriterGenerationService,
  createWritingScan,
  createWritingCoordinator,
  executeWriting,
  DirectorGatewayError,
  DomainError,
  loadContentSafetyService,
  loadDbPoolConfigFromEnv,
  loadGiteaConfigFromEnv,
  loadValkeyConfigFromEnv,
  STATIC_TOOL_REGISTRY,
  ReviewerGatewayError,
  WriterGatewayError
} from "@narrative-maestro/core";
import type {
  AuthService,
  AutoReviewCoordinator,
  WritingCoordinator,
  ChapterStreamLeaseService,
  ChapterService,
  DbClient,
  DbClientLogger,
  DirectorLlmGatewayPort,
  DirectorMainTurnLeaseService,
  DirectorSideService,
  DirectorSideTurnLeaseService,
  DirectorService,
  OutlineService,
  ProjectService,
  ReviewerLlmGatewayPort,
  ReviewerService,
  MaterialService,
  RuleService,
  WriterGenerationService,
  WriterLlmGatewayPort,
  ValkeyClient,
  ValkeyClientLogger
} from "@narrative-maestro/core";
import {
  createLlmGateway,
  LOCAL_PROVIDER_ID,
  LlmGatewayError,
  loadLlmConfigFromEnv,
  MockLlmProvider
} from "@narrative-maestro/llm";
import type {
  LlmGateway,
  LlmGatewayStreamEvent,
  LlmProviderRequest,
  LlmProviderResult
} from "@narrative-maestro/llm";

import type { AppConfig } from "./config/env.ts";
import { errorLogFields, rootLogger } from "./lib/logger.ts";
import { writingGateway } from "./lib/writing-gateway.ts";
import { deterministicReviewerMockContent } from "./lib/reviewer-mock.ts";
import {
  chapterPublishResultToVersionResource,
  chapterDetailToResource,
  chapterRecordToResource,
  adoptionToReceipt,
  draftDiscardToResponse,
  toChapterConflictCurrent
} from "./lib/wire/chapter-mapper.ts";
import { directorTurnResultToResponse } from "./lib/wire/director-mapper.ts";
import { outlineDeleteToResponse, outlineRecordToResource } from "./lib/wire/outline-mapper.ts";
import { projectRecordToResource } from "./lib/wire/project-mapper.ts";
import { grantResource, catalogResource, turnReceipt, contributionReceipt } from "./lib/wire/cli-mapper.ts";
import { reviewReportRecordToSummary } from "./lib/wire/reviewer-mapper.ts";
import { planSummary, entryToResource } from "./lib/wire/material-mapper.ts";
import { ruleRecordToResource } from "./lib/wire/rule-mapper.ts";
import {
  writerTerminalOutcomeToSnapshot,
  writerTerminalSnapshotToOutcome
} from "./lib/wire/writer-terminal-mapper.ts";

export interface Container {
  readonly cliService: CliService;
  readonly authService: AuthService;
  readonly projectService: ProjectService;
  readonly chapterService: ChapterService;
  readonly materialService: MaterialService;
  readonly ruleService: RuleService;
  readonly outlineService: OutlineService;
  readonly directorService: DirectorService;
  readonly directorSideService: DirectorSideService;
  readonly writerGenerationService: WriterGenerationService;
  readonly reviewerService: ReviewerService;
  readonly autoReviewCoordinator: AutoReviewCoordinator;
  readonly writingCoordinator: WritingCoordinator;
  readonly chapterStreamLeaseService: ChapterStreamLeaseService;
  readonly directorMainTurnLeaseService: DirectorMainTurnLeaseService;
  readonly directorSideTurnLeaseService: DirectorSideTurnLeaseService;
  readonly valkeyClient: ValkeyClient;
  readonly dbClient: DbClient;
  /** 停止租约 timer 后关闭 Valkey / DB；幂等且完整汇总关闭失败。 */
  readonly close: () => Promise<void>;
}

function deterministicMockResult(request: Readonly<LlmProviderRequest>): LlmProviderResult {
  const content =
    request.taskKind === "director_planning"
      ? JSON.stringify(
          request.messages[0]?.content.startsWith("为本轮写作委托")
            ? {
                reply: "我会写一份示例稿。你可以继续写，等稿子准备好，再对照原文挑选喜欢的部分。",
                outline: "城里最后一次钟响时，守门人必须选出下一位接班人。",
                chapter_plan: "从守门人收到一封没有署名的信写起，以钟声打断他的决定。"
              }
            : {
                reply: "不妨先想想，主角做了什么选择，才让事情变得不可收拾？也可以选一章，让我先写一版。"
              }
        )
      : request.taskKind === "director_inspiration"
        ? "主角最想要什么？如果只能在愿望和最在乎的人之间选一个，主角会怎么选？"
        : request.taskKind === "director_side_query"
          ? "可以先给主角一件眼下非做不可的事。比如，天亮前要找到寄信人。读者就知道主角为何连夜出门了。"
          : request.taskKind === "chapter_review"
            ? deterministicReviewerMockContent(request.messages)
            : [
                "夜色沉入城墙，远处的钟声沿着石巷一层层传来。",
                "",
                "主人公停在门前。信上说，听到第十二声钟响才能敲门。第十一声刚落，门却从里面开了。"
              ].join("\n");
  const inputCharacters = request.messages.reduce((total, message) => total + message.content.length, 0);
  const inputTokens = Math.max(1, Math.ceil(inputCharacters / 2));
  const outputTokens = Math.max(1, Math.ceil(content.length / 2));
  const used = inputTokens + outputTokens;
  const limit = 131_072;
  return {
    callId: request.callId,
    providerRequestId: null,
    model: request.model,
    content,
    usage: { inputTokens, outputTokens, cacheHitTokens: 0, cacheCreationTokens: 0 },
    status: "succeeded",
    contextCapacity: { used, limit, utilization: used / limit },
    finishReason: "stop",
    errorCode: null
  };
}

function toWriterGatewayPort(gateway: LlmGateway): WriterLlmGatewayPort {
  const translate = (cause: unknown): never => {
    if (cause instanceof LlmGatewayError) {
      const lastAttempt = cause.attempts.at(-1);
      throw new WriterGatewayError(
        cause.code,
        cause.retryable,
        cause.params,
        cause.usageEventIds,
        lastAttempt === undefined
          ? null
          : {
              callId: lastAttempt.callId,
              attemptNo: lastAttempt.attemptNo,
              retryCount: Math.max(0, cause.attempts.length - 1)
            },
        cause
      );
    }
    throw cause;
  };
  const mapEvent = (event: Readonly<LlmGatewayStreamEvent>) => {
    switch (event.type) {
      case "content":
        return { type: "content" as const, text: event.text, contentOffset: event.contentOffset };
      case "thinking":
        return { type: "thinking" as const, text: event.text, redacted: event.redacted };
      case "progress":
        return { type: "progress" as const, stage: event.stage, attemptNo: event.attemptNo };
      case "usage":
        return {
          type: "usage" as const,
          attempt: {
            callId: event.attempt.callId,
            usageEventId: event.attempt.usageEventId,
            attemptNo: event.attempt.attemptNo,
            attemptStatus: event.attempt.status,
            providerFamily: event.providerFamily,
            modelUsed: event.attempt.modelUsed,
            inputTokens: event.attempt.usage.inputTokens,
            outputTokens: event.attempt.usage.outputTokens,
            cacheHitTokens: event.attempt.usage.cacheHitTokens,
            cacheCreationTokens: event.attempt.usage.cacheCreationTokens,
            costMicrounits: event.attempt.costMicrounits,
            currency: event.attempt.currency
          }
        };
    }
  };

  return {
    planCall(input) {
      try {
        return gateway.planCall(input);
      } catch (cause) {
        return translate(cause);
      }
    },
    async callStream(meterContext, request, observer, options) {
      try {
        const result = await gateway.callStream(
          meterContext,
          request,
          { onEvent: (event) => observer.onEvent(mapEvent(event)) },
          { executionSignal: options.executionSignal }
        );
        return {
          content: result.content,
          finalCallId: result.finalAttempt.callId,
          usageEventIds: result.usageEventIds
        };
      } catch (cause) {
        return translate(cause);
      }
    }
  };
}

function toDirectorGatewayPort(gateway: LlmGateway): DirectorLlmGatewayPort {
  const translate = (cause: unknown): never => {
    if (cause instanceof LlmGatewayError) {
      const lastAttempt = cause.attempts.at(-1);
      throw new DirectorGatewayError(
        cause.code,
        cause.retryable,
        cause.params,
        cause.usageEventIds,
        lastAttempt === undefined
          ? null
          : {
              callId: lastAttempt.callId,
              attemptNo: lastAttempt.attemptNo,
              retryCount: Math.max(0, cause.attempts.length - 1)
            },
        cause
      );
    }
    throw cause;
  };
  const mapEvent = (event: Readonly<LlmGatewayStreamEvent>) => {
    switch (event.type) {
      case "content":
        return { type: "content" as const, text: event.text, contentOffset: event.contentOffset };
      case "thinking":
        return { type: "thinking" as const, text: event.text, redacted: event.redacted };
      case "progress":
        return { type: "progress" as const, stage: event.stage, attemptNo: event.attemptNo };
      case "usage":
        return {
          type: "usage" as const,
          attempt: {
            callId: event.attempt.callId,
            usageEventId: event.attempt.usageEventId,
            attemptNo: event.attempt.attemptNo,
            attemptStatus: event.attempt.status,
            providerFamily: event.providerFamily,
            modelUsed: event.attempt.modelUsed,
            inputTokens: event.attempt.usage.inputTokens,
            outputTokens: event.attempt.usage.outputTokens,
            cacheHitTokens: event.attempt.usage.cacheHitTokens,
            cacheCreationTokens: event.attempt.usage.cacheCreationTokens,
            costMicrounits: event.attempt.costMicrounits,
            currency: event.attempt.currency
          }
        };
    }
  };

  return {
    planCall(input) {
      try {
        return gateway.planCall(input);
      } catch (cause) {
        return translate(cause);
      }
    },
    async callStream(meterContext, request, observer, options) {
      try {
        const result = await gateway.callStream(
          meterContext,
          request,
          { onEvent: (event) => observer.onEvent(mapEvent(event)) },
          { executionSignal: options.executionSignal }
        );
        return {
          content: result.content,
          finalAttempt: {
            callId: result.finalAttempt.callId,
            attemptNo: result.finalAttempt.attemptNo,
            retryCount: Math.max(0, result.attempts.length - 1)
          },
          usageEventIds: result.usageEventIds
        };
      } catch (cause) {
        return translate(cause);
      }
    }
  };
}

function toReviewerGatewayPort(gateway: LlmGateway): ReviewerLlmGatewayPort {
  const translate = (cause: unknown): never => {
    if (cause instanceof LlmGatewayError) {
      const lastAttempt = cause.attempts.at(-1);
      throw new ReviewerGatewayError(
        cause.code,
        cause.retryable,
        cause.params,
        cause.usageEventIds,
        lastAttempt === undefined
          ? null
          : {
              callId: lastAttempt.callId,
              attemptNo: lastAttempt.attemptNo,
              retryCount: Math.max(0, cause.attempts.length - 1)
            },
        cause
      );
    }
    throw cause;
  };

  return {
    planCall(input) {
      try {
        return gateway.planCall(input);
      } catch (cause) {
        return translate(cause);
      }
    },
    async callStream(meterContext, request, observer, options) {
      try {
        const result = await gateway.callStream(
          meterContext,
          request,
          {
            onEvent: (event) => {
              switch (event.type) {
                case "content":
                  return observer.onEvent({
                    type: "content",
                    text: event.text,
                    contentOffset: event.contentOffset
                  });
                case "thinking":
                  return observer.onEvent({
                    type: "thinking",
                    text: event.text,
                    redacted: event.redacted
                  });
                case "progress":
                  return observer.onEvent({
                    type: "progress",
                    stage: event.stage,
                    attemptNo: event.attemptNo
                  });
                case "usage":
                  return observer.onEvent({
                    type: "usage",
                    attempt: {
                      callId: event.attempt.callId,
                      usageEventId: event.attempt.usageEventId
                    }
                  });
              }
            }
          },
          { executionSignal: options.executionSignal }
        );
        return {
          content: result.content,
          finalAttempt: {
            callId: result.finalAttempt.callId,
            attemptNo: result.finalAttempt.attemptNo,
            retryCount: Math.max(0, result.attempts.length - 1)
          },
          usageEventIds: result.usageEventIds
        };
      } catch (cause) {
        return translate(cause);
      }
    }
  };
}

function toError(value: unknown): Error {
  return value instanceof Error ? value : new Error(String(value));
}

async function collectCloseErrors(operations: readonly (() => Promise<void>)[]): Promise<Error[]> {
  const settled = await Promise.allSettled(operations.map(async (operation) => operation()));
  return settled.flatMap((result) => (result.status === "rejected" ? [toError(result.reason)] : []));
}

function throwCloseErrors(errors: readonly Error[], message: string): void {
  if (errors.length === 1) {
    const error = errors[0];
    if (error !== undefined) throw error;
  }
  if (errors.length > 1) throw new AggregateError(errors, message);
}

export async function buildContainer(
  config: Readonly<AppConfig>,
  envSource: Readonly<Record<string, string | undefined>>
): Promise<Container> {
  // 内容安全策略是发布硬门禁：配置缺失 / schema 非法必须在建立外部连接前 fail-fast，禁止空表放行。
  const contentSafetyService = loadContentSafetyService();
  // 把 pino rootLogger 适配成 core 的 DbClientLogger 端口（core 不依赖 pino）。两条连接事件经此落结构化日志，
  // 各自可见性边界不同（诚实版，不谎报「强杀必可见」）：
  //   - onnotice(severity≥WARNING) → warn：PG 端警告/错误**通知**可见（修正原 onnotice:()=>{} 静默吞警告）。
  //   - onclose(connId) → debug：连接回收/重连的低信号生命周期。空闲连接被后端强杀/网络抖动时 postgres.js
  //     内部透明重连、仅此 debug 留痕（默认 LOG_LEVEL=info 不打）；正在执行的查询被强杀/断链的错误另经
  //     query reject → service → onError 记 error 可见，不在本路径（#31 可见性加固）。
  const dbLogger: DbClientLogger = {
    debug: (obj, msg) => {
      rootLogger.debug(obj, msg);
    },
    warn: (obj, msg) => {
      rootLogger.warn(obj, msg);
    }
  };
  const valkeyLogger: ValkeyClientLogger = {
    info: (obj, msg) => {
      rootLogger.info(obj, msg);
    },
    warn: (obj, msg) => {
      rootLogger.warn(obj, msg);
    },
    error: (obj, msg) => {
      rootLogger.error(obj, msg);
    }
  };

  const configuredLlm = loadLlmConfigFromEnv(envSource);
  const dbPoolConfig = loadDbPoolConfigFromEnv(envSource);
  const dbClient = await createDbClient(dbPoolConfig, { logger: dbLogger });
  let valkeyClient: ValkeyClient | undefined;
  try {
    // #103：组合根只建一个共享连接；#101 租约、#38 限流 Lua 与 #32 PING 均注入此实例。
    const connectedValkeyClient = await createValkeyClient(loadValkeyConfigFromEnv(envSource), {
      logger: valkeyLogger
    });
    valkeyClient = connectedValkeyClient;
    const chapterStreamLeaseService = createChapterStreamLeaseService({ client: connectedValkeyClient });
    const directorMainTurnLeaseService = createDirectorMainTurnLeaseService({
      client: connectedValkeyClient
    });
    const directorSideThreadStore = createDirectorSideThreadStore({
      client: connectedValkeyClient
    });
    const directorSideTurnLeaseService = createDirectorSideTurnLeaseService({
      client: connectedValkeyClient
    });
    const tx = createPgTransactions({ client: dbClient, buildTenantDb, buildSystemDb });
    // 触发源在 Reviewer 之前装配；启动前不会接收请求，提交后的通知指向最终协调器。
    const autoReviewWakeSink = {
      wake: (requestId: string) => {
        autoReviewCoordinator.wake(requestId);
      }
    };
    const { withIdempotentUnitOfWork } = createIdempotentUnitOfWork({
      withTenantTransaction: tx.withTenantTransaction,
      // tx3 记失败终态 / 外部副作用补偿的「次级失败」经此上报——绝不静默吞（对齐「不埋雷」规范）。
      // 只结构化记录、不覆盖原始业务错误：让 processing 卡单、孤儿仓补偿失败对运维可见，供对账（#37）兜底。
      onBackgroundError: (context, err) => {
        rootLogger.error(
          {
            event: "idempotency.background_error",
            context,
            ...errorLogFields(err)
          },
          "幂等 UoW 后台操作失败"
        );
      }
    });

    const authService = createAuthService({
      withSystemTransaction: tx.withSystemTransaction,
      sessionTtlMs: config.session.ttlMs
    });

    // GiteaClient：一个实例同时实现 GitRepoProvisioner（建仓，项目级）+ GitContentStore（读/提交文件，章节级）。
    // 配置缺 token → loadGiteaConfigFromEnv 抛 ZodError → 启动失败。
    const giteaClient = createGiteaClient(loadGiteaConfigFromEnv(envSource));
    const cliService = createCliService({
      ...tx,
      contentSafetyService,
      toReceiptSnapshot: contributionReceipt,
      toTurnSnapshot: turnReceipt,
      leaseService: directorMainTurnLeaseService,
      onBackgroundError: (event, error) => {
        rootLogger.error({ event, ...errorLogFields(error) }, "本机对话清理失败");
      },
      gitContentStore: giteaClient,
      withIdempotentUnitOfWork,
      toCatalogSnapshot: catalogResource,
      toGrantSnapshot: grantResource
    });

    const projectService = createProjectService({
      withTenantTransaction: tx.withTenantTransaction,
      withIdempotentUnitOfWork,
      gitRepoProvisioner: giteaClient,
      // 注入 wire mapper：domain ProjectRecord → JSON-safe wire 快照（首次响应与重放响应同一份映射）。
      toProjectSnapshot: projectRecordToResource
    });

    const chapterService = createChapterService({
      withTenantTransaction: tx.withTenantTransaction,
      withIdempotentUnitOfWork,
      autoReviewWakeSink,
      // publish 钩子用同一 GiteaClient 的 GitContentStore 面（读草稿对应文件 + 幂等 commit）。
      gitContentStore: giteaClient,
      contentSafetyService,
      // 版本读（A.11-P4）用同一 GiteaClient 的 GitHistoryReader 面（取 commit message）。
      gitHistoryReader: giteaClient,
      toChapterSnapshot: chapterRecordToResource,
      toDraftDiscardSnapshot: draftDiscardToResponse,
      toChapterReviewDecisionSnapshot: chapterDetailToResource,
      // 乐观锁和草稿来源冲突的 current 由 wire 边界构造；core 只依赖注入的纯 mapper，不反向依赖 API DTO。
      toChapterConflictCurrent,
      toRuleConflictCurrent: ruleRecordToResource,
      // publish 结果 → ChapterVersionResource（幂等快照 + 首次响应同一份映射）。
      toChapterVersionSnapshot: chapterPublishResultToVersionResource
    });

    const materialService = createMaterialService({
      withTenantTransaction: tx.withTenantTransaction,
      withIdempotentUnitOfWork,
      toRuleConflictCurrent: ruleRecordToResource,
      toChapterConflictCurrent,
      chapterService,
      toAdoptionSnapshot: adoptionToReceipt,
      contentSafetyService,
      toMaterialSnapshot: entryToResource,
      toOutlineConflictCurrent: outlineRecordToResource,
      toPlanSnapshot: planSummary
    });
    const ruleService = createRuleService({
      withTenantTransaction: tx.withTenantTransaction,
      withIdempotentUnitOfWork,
      // 同一 mapper 同时作为 create 幂等快照与 revision_conflict current，确保首次/重放/冲突形状一致。
      toRuleSnapshot: ruleRecordToResource
    });

    const outlineService = createOutlineService({
      withTenantTransaction: tx.withTenantTransaction,
      withIdempotentUnitOfWork,
      toOutlineSnapshot: outlineRecordToResource,
      toOutlineDeleteSnapshot: outlineDeleteToResponse
    });

    const writerContextSource = createWriterContextSource({
      withTenantTransaction: tx.withTenantTransaction,
      gitContentStore: giteaClient
    });
    const reviewerContextSource = createReviewerContextSource({
      withTenantTransaction: tx.withTenantTransaction,
      gitContentStore: giteaClient,
      toChapterConflictCurrent
    });
    const directorContextSource = createDirectorContextSource({
      withTenantTransaction: tx.withTenantTransaction
    });
    const directorSideAnchorReader = createDirectorSideAnchorReader({
      withTenantTransaction: tx.withTenantTransaction
    });
    const directorSideContextSource = createDirectorSideContextSource({
      anchorReader: directorSideAnchorReader,
      store: directorSideThreadStore
    });
    const contextOrchestrator = createContextOrchestrator({
      source: writerContextSource,
      reviewerSource: reviewerContextSource,
      directorSource: directorContextSource,
      directorSideSource: directorSideContextSource,
      toRuleConflictCurrent: ruleRecordToResource
    });

    // 工作台只注册管理员显式选择的本机模型或默认模拟渠道。仅提供云端密钥不会外呼。
    // 本机模式保留既有生产配额门禁，实际 token 仍按原计量路径入账。
    const mockProvider = configuredLlm.local
      ? undefined
      : new MockLlmProvider("mock_writer", deterministicMockResult);
    const allowedProvider = mockProvider?.providerId ?? LOCAL_PROVIDER_ID;
    const llmGateway = createLlmGateway({
      config: configuredLlm.local
        ? configuredLlm
        : { deepseek: null, defaultModel: configuredLlm.defaultModel },
      ...(mockProvider ? { mockProvider } : {}),
      metering: {
        withTenantTransaction: tx.withTenantTransaction,
        pricing: {
          [configuredLlm.defaultModel]: { inputPerToken: 0, outputPerToken: 0 }
        },
        providerCostMultiplier: (providerId) => {
          if (providerId !== allowedProvider) {
            throw new Error(`模型网关收到未配置 provider：${providerId}`);
          }
          return 1;
        },
        resolveUserTimezone: (ctx) =>
          tx.withTenantTransaction(ctx, (db) => db.tenantMembers.billingTimezone()),
        resolveChapterProjectId: (tenantContext, chapterId) =>
          tx.withTenantTransaction(tenantContext, async (tenantDb) => {
            const chapter = await tenantDb.chapters.findChapterById(chapterId);
            return chapter?.deletedAt === null ? chapter.projectId : null;
          }),
        clock: { now: () => new Date() },
        currency: "CNY"
      },
      onObserverError: (error) => {
        rootLogger.warn(
          { event: "llm.gateway_observer_detached", ...errorLogFields(error) },
          "LLM Gateway 下游观察者已断开"
        );
      }
    });
    const writerGenerationService = createWriterGenerationService({
      withTenantTransaction: tx.withTenantTransaction,
      withIdempotentUnitOfWork,
      autoReviewWakeSink,
      contextOrchestrator,
      gateway: toWriterGatewayPort(llmGateway),
      quotaPreflight: {
        assertAllowed: () => {
          if (config.isProduction) {
            return Promise.reject(
              new DomainError("system.dependency_unavailable", {
                params: { dependency: "quota" },
                idempotencyFinal: false,
                message: "#38 完成前禁止生产 Writer provider 调用"
              })
            );
          }
          return Promise.resolve();
        }
      },
      leaseService: chapterStreamLeaseService,
      gitContentStore: giteaClient,
      gitHistoryReader: giteaClient,
      contentSafetyService,
      toChapterConflictCurrent,
      toRuleConflictCurrent: ruleRecordToResource,
      toTerminalSnapshot: writerTerminalOutcomeToSnapshot,
      fromTerminalSnapshot: writerTerminalSnapshotToOutcome,
      onBackgroundError: (context, error) => {
        rootLogger.error(
          {
            event: context,
            ...errorLogFields(error)
          },
          "Writer 后台任务失败"
        );
      }
    });
    const reviewerService = createReviewerService({
      withTenantTransaction: tx.withTenantTransaction,
      contextOrchestrator,
      gateway: toReviewerGatewayPort(llmGateway),
      quotaPreflight: {
        assertAllowed: () => {
          if (config.isProduction) {
            return Promise.reject(
              new DomainError("system.dependency_unavailable", {
                params: { dependency: "quota" },
                idempotencyFinal: false,
                message: "#38 完成前禁止生产 Reviewer provider 调用"
              })
            );
          }
          return Promise.resolve();
        }
      },
      toChapterConflictCurrent,
      toReviewSnapshot: reviewReportRecordToSummary,
      onBackgroundError: (context, error) => {
        rootLogger.error(
          {
            event: context,
            ...errorLogFields(error)
          },
          "Reviewer 后台任务失败"
        );
      }
    });
    const autoReviewCoordinator = createAutoReviewCoordinator({
      scanSource: createAutoReviewScanPool(dbPoolConfig, { logger: dbLogger }),
      reviewerService,
      settlementSource: createAutoReviewSettlementPool(dbPoolConfig, { logger: dbLogger }),
      onDiagnostic: (diagnostic) => {
        rootLogger.warn(diagnostic, "自动审核协调器需要关注");
      }
    });
    const proposals = createChapterStreamLeaseService({
      client: connectedValkeyClient,
      purpose: "writer-proposal"
    });
    const proposalGateway = writingGateway(llmGateway);
    const writingCoordinator = createWritingCoordinator({
      scan: createWritingScan(dbClient),
      execute: (job, signal) =>
        executeWriting(
          {
            withTenantTransaction: tx.withTenantTransaction,
            sources: { chapterService, toChapterConflictCurrent },
            contentSafetyService,
            leases: proposals,
            gateway: proposalGateway
          },
          job,
          signal
        ),
      onError(operation, taskId) {
        rootLogger.warn({ event: "writing.coordinator_failure", operation, taskId }, "候选写作需要核对");
      }
    });
    const directorService = createDirectorService({
      onWritingQueued: () => {
        writingCoordinator.wake();
      },
      writingSources: { chapterService, toChapterConflictCurrent },
      withTenantTransaction: tx.withTenantTransaction,
      contextOrchestrator,
      gateway: toDirectorGatewayPort(llmGateway),
      quotaPreflight: {
        assertAllowed: () => {
          if (config.isProduction) {
            return Promise.reject(
              new DomainError("system.dependency_unavailable", {
                params: { dependency: "quota" },
                idempotencyFinal: false,
                message: "#38 完成前禁止生产 Director provider 调用"
              })
            );
          }
          return Promise.resolve();
        }
      },
      leaseService: directorMainTurnLeaseService,
      contentSafetyService,
      toolRegistry: STATIC_TOOL_REGISTRY,
      toDirectorSnapshot: directorTurnResultToResponse,
      toProjectSnapshot: projectRecordToResource,
      onBackgroundError: (context, error) => {
        rootLogger.error(
          {
            event: context,
            ...errorLogFields(error)
          },
          "Director 后台任务失败"
        );
      }
    });
    const directorSideService = createDirectorSideService({
      anchorReader: directorSideAnchorReader,
      store: directorSideThreadStore,
      leaseService: directorSideTurnLeaseService,
      contextOrchestrator,
      gateway: toDirectorGatewayPort(llmGateway),
      quotaPreflight: {
        assertAllowed: () => {
          if (config.isProduction) {
            return Promise.reject(
              new DomainError("system.dependency_unavailable", {
                params: { dependency: "quota" },
                idempotencyFinal: false,
                message: "#38 完成前禁止生产 Director side provider 调用"
              })
            );
          }
          return Promise.resolve();
        }
      },
      contentSafetyService,
      toolRegistry: STATIC_TOOL_REGISTRY,
      audit: createDirectorSideAuditPort({ withTenantTransaction: tx.withTenantTransaction }),
      onBackgroundError: (context, error) => {
        rootLogger.error(
          {
            event: context,
            ...errorLogFields(error)
          },
          "Director side 后台任务失败"
        );
      }
    });

    let closePromise: Promise<void> | undefined;
    const close = (): Promise<void> => {
      closePromise ??= (async () => {
        // 先同步停止协调器接单，同时触发 Reviewer abort；之后再停租约与连接。
        const agentErrors = await collectCloseErrors([
          async () => cliService.closeContextReads(),
          async () => autoReviewCoordinator.close(),
          async () => writingCoordinator.close(),
          async () => writerGenerationService.close(),
          async () => reviewerService.close(),
          async () => directorService.close(),
          async () => directorSideService.close()
        ]);
        const leaseErrors = await collectCloseErrors([
          async () => chapterStreamLeaseService.close(),
          async () => proposals.close(),
          async () => directorMainTurnLeaseService.close(),
          async () => directorSideTurnLeaseService.close()
        ]);
        const connectionErrors = await collectCloseErrors([
          async () => connectedValkeyClient.close(),
          async () => dbClient.close()
        ]);
        throwCloseErrors(
          [...agentErrors, ...leaseErrors, ...connectionErrors],
          "API container 多项资源关闭失败"
        );
      })();
      return closePromise;
    };

    autoReviewCoordinator.start();
    if (!config.isProduction) writingCoordinator.start();
    return {
      authService,
      cliService,
      projectService,
      chapterService,
      materialService,
      ruleService,
      outlineService,
      directorService,
      directorSideService,
      writerGenerationService,
      reviewerService,
      autoReviewCoordinator,
      writingCoordinator,
      chapterStreamLeaseService,
      directorMainTurnLeaseService,
      directorSideTurnLeaseService,
      valkeyClient: connectedValkeyClient,
      dbClient,
      close
    };
  } catch (cause) {
    // 启动装配任一步失败都回收已创建连接；清理失败与原始根因一起上抛，禁止泄漏 socket 或覆盖首错。
    const cleanupOperations: (() => Promise<void>)[] = [async () => dbClient.close()];
    if (valkeyClient !== undefined) cleanupOperations.unshift(async () => valkeyClient?.close());
    const cleanupErrors = await collectCloseErrors(cleanupOperations);
    if (cleanupErrors.length > 0) {
      throw new AggregateError([toError(cause), ...cleanupErrors], "API container 启动失败且资源清理不完整");
    }
    throw cause;
  }
}
