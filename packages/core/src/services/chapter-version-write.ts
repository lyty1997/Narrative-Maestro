/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：实现章节版本写入流程及其业务不变量。
 */

/**
 * 章节写链核心（#41）：写链依赖/契约类型 + createChapter + publish/revert 共享的版本写机制。
 *
 * publish（A.11-P3 / §8.3）与 revert（A.11-P5 / §6）是同一形状的「版本写」——UoW（外部副作用钩子 commit +
 * tx2 原子写 git_ref + chapter_versions + 事件）——共同骨架收在 buildVersionTx2Handler + buildVersionUowOptions，
 * 差异用 VersionWritePlan 策略注入。两操作各自的钩子体（读+预校验+gitea I/O，语义分歧大）分别落在 chapter-publish.ts /
 * chapter-revert.ts，由 facade 组合；本文件**不** import 那两文件，保依赖单向无环。跨存储一致性模型见 chapter-publish-spec §3.5。
 */
import { createUuidV7 } from "@narrative-maestro/shared";
import type { UUIDv7 } from "@narrative-maestro/shared";

import type { ChapterId, CommandContext, ProjectId, RequestContext, TenantContext } from "../context.ts";
import type {
  ExternalEffectFn,
  IdempotentFinalFailureFn,
  IdempotentOutcome,
  IdempotentUowOptionsBase,
  TenantDb,
  WithIdempotentUnitOfWork,
  WithTenantTransaction
} from "../db/transaction.ts";
import type {
  CreateChapterCommand,
  PublishChapterCommand,
  RevertChapterCommand
} from "../domain/commands.ts";
import type { ChapterRecord, ChapterVersionRecord, EventStoreRecord, RuleRecord } from "../domain/records.ts";
import { ContentSafetyDomainError, DomainError } from "../errors.ts";
import type { ChapterVersionSource } from "../repositories/chapter-version-repository.ts";
import { RepositoryConflictError } from "../repositories/pg/errors.ts";
import { chapterWriteInvariant, type ChapterConflictCurrentMapper } from "./chapter-conflict.ts";
import { appendAutoReviewRequest, reviewSubmissionStream } from "./auto-review-trigger.ts";
import type { AutoReviewWakeSink } from "./auto-review-trigger.ts";
import { ChapterReviewResubmittedV1Schema } from "../domain/auto-review-events.ts";
import type { ChapterReviewOperationContext } from "./chapter-review-basis.ts";
import { linkStatus } from "./chapter-plan.ts";
import { requireReviewedCurrentRule } from "./chapter-review-basis.ts";
import {
  applySubmitForReview,
  requireOwningProject,
  requireVisibleChapter,
  type ChapterPublishResult,
  type VersionEffect
} from "./chapter-service-support.ts";
import { translateRepositoryConflict } from "./conflict-translation.ts";
import { sha256Hex } from "./content-hash.ts";
import type { ContentSafetyService } from "./content-safety-service.ts";
import type { GitContentStore } from "./git-content-store.ts";
import { computeRequestHash } from "./request-hash.ts";

// publish 外部副作用钩子产出 = 共同字段 VersionEffect（publish 无额外字段）。
export type PublishEffect = VersionEffect;

// revert 外部副作用钩子产出 = 共同字段 + revert 专属 fromGitRef（写 chapter.reverted.from_git_ref 留痕）。
export interface RevertEffect extends VersionEffect {
  fromGitRef: string | null; // revert 前的 chapters.git_ref（事件 from_git_ref；当前无发布版本时为 null）
}

// 写链依赖（facade 的 ChapterServiceDeps 是其超集，结构兼容直接传入）。chapter-publish.ts / chapter-revert.ts 共用。
export interface ChapterWriteDeps {
  readonly withTenantTransaction: WithTenantTransaction;
  readonly withIdempotentUnitOfWork: WithIdempotentUnitOfWork;
  // 章节正文读/幂等提交端口（A.11-P2）：publish/revert 钩子注入真 GiteaClient。
  readonly gitContentStore: GitContentStore;
  // L1/L3 共用内容安全端口；publish 在任何 Gitea 调用前以 source=commit 扫描权威 L2 草稿。
  readonly contentSafetyService: ContentSafetyService;
  // domain ChapterRecord → JSON-safe 资源快照（createChapter 用；core 不 import wire DTO）。
  readonly toChapterSnapshot: (chapter: ChapterRecord) => unknown;
  // publish/revert 结果 → ChapterVersionResource 快照（幂等重放与首次响应用同一份映射）。
  readonly toChapterVersionSnapshot: (result: ChapterPublishResult) => unknown;
  // 章节乐观锁与草稿来源冲突 → JSON-safe current（由 API 边界 mapper 生成，core 不 import wire DTO）。
  readonly toChapterConflictCurrent: ChapterConflictCurrentMapper;
  readonly toRuleConflictCurrent: (rule: Readonly<RuleRecord>) => unknown;
  readonly autoReviewWakeSink?: AutoReviewWakeSink;
  readonly onBackgroundError?: (context: string, error: unknown) => void;
}

// 写方法组（facade 的 ChapterService 继承本接口 → 保证签名不漂移）。
export interface ChapterWriteMethods {
  // 创建章节：校验 project 属租户 → UoW 内写 chapters + append chapter.created；返回 IdempotentOutcome。
  createChapter(
    ctx: TenantContext,
    requestContext: RequestContext,
    command: CreateChapterCommand,
    opts: CommandContext
  ): Promise<IdempotentOutcome<ChapterRecord>>;
  // 发布：把 L2 草稿提交为正式版本（A.11 §4）。钩子内 Gitea commit + 预校验三锁，tx2 原子写
  // publishGitRef + chapter_versions + chapter.published（+ submit_for_review 时迁 REVIEWING）。成功统一 201。
  publish(
    ctx: TenantContext,
    requestContext: RequestContext,
    command: PublishChapterCommand,
    opts: CommandContext
  ): Promise<IdempotentOutcome<ChapterPublishResult>>;
  // 回退（A.11-P5 / §6）：把 targetSha 历史版本正文作为新前向 commit 重提（非 git reset）。钩子内取目标正文 +
  // 预校验主行 revision，tx2 用 revertGitRef（仅主行锁、**不碰草稿**）+ chapter_versions(source=revert) + chapter.reverted。成功统一 201。
  revert(
    ctx: TenantContext,
    requestContext: RequestContext,
    command: RevertChapterCommand,
    opts: CommandContext
  ): Promise<IdempotentOutcome<ChapterPublishResult>>;
}

// 0003 前 chapter.create 直接 hash 原始 command，因此 nullish 可选字段会因“省略 / 显式 null”形成不同旧 hash。
// 新契约把两种写法统一为 null；为仍可 replay 的旧幂等行枚举语义等价的有限笛卡尔积，不能把其它业务字段纳入兼容面。
function legacyCreateChapterRequestHashes(
  operationType: CommandContext["operationType"],
  command: Readonly<CreateChapterCommand>,
  canonicalHash: string
): readonly string[] {
  const volumeVariants: readonly (CreateChapterCommand["volumeId"] | undefined)[] =
    command.volumeId == null ? [undefined, null] : [command.volumeId];
  const ruleVariants: readonly (CreateChapterCommand["ruleId"] | undefined)[] =
    command.ruleId == null ? [undefined, null] : [command.ruleId];
  const hashes = new Set<string>();

  for (const volumeId of volumeVariants) {
    for (const ruleId of ruleVariants) {
      // 先克隆完整 command，再只切换两个历史规范化字段；未来新增业务字段时不会被手工重建静默漏掉。
      const legacyCommand: CreateChapterCommand = { ...command };
      if (volumeId === undefined) delete legacyCommand.volumeId;
      else legacyCommand.volumeId = volumeId;
      if (ruleId === undefined) delete legacyCommand.ruleId;
      else legacyCommand.ruleId = ruleId;
      hashes.add(computeRequestHash(operationType, legacyCommand));
    }
  }

  hashes.delete(canonicalHash);
  return [...hashes];
}

export async function replayLegacyVersion(
  deps: Readonly<ChapterWriteDeps>,
  ctx: TenantContext,
  opts: CommandContext,
  requestHash: string
): Promise<IdempotentOutcome<ChapterPublishResult>> {
  const response = await deps.withTenantTransaction(ctx, (tx) =>
    tx.idempotency.readLegacyVersionResponse({
      tenantId: ctx.tenantId,
      userId: ctx.userId,
      operationType: opts.operationType,
      idempotencyKey: opts.idempotencyKey,
      requestHash
    })
  );
  if (response === null)
    throw new DomainError("request.validation_failed", { params: { field: "review_rule_id" } });
  return { replayed: true, ...response };
}

// publish / revert 共享的 UoW 选项骨架（code review #12）：两者出参同形 ChapterVersionResource、成功统一 201
//（§4.3 单一固定值）、资源类型 chapter_version、从实际结果提取 version.id、同一份 toChapterVersionSnapshot。
// 抽出骨架避免两处复制这 7 个字段——漏改一处（如只在 publish 改 successStatus）会让 publish / revert 的幂等快照口径悄悄漂移。
// E = 外部副作用钩子产出类型（PublishEffect / RevertEffect）。返回 WithEffect 变体（而非条件类型）：本 helper 恒提供
// externalEffect，且泛型 E 未解析时对象字面量无法赋给条件类型（inference into conditional 退化，#26）——直接用有钩子变体既精确又避坑。
export function buildVersionUowOptions<E>(args: {
  readonly opts: CommandContext;
  readonly requestHash: string;
  readonly toSnapshot: (result: ChapterPublishResult) => unknown;
  readonly externalEffect: ExternalEffectFn<E>;
  readonly onFinalFailure?: IdempotentFinalFailureFn;
}): IdempotentUowOptionsBase<ChapterPublishResult> & { externalEffect: ExternalEffectFn<E> } {
  return {
    operationType: args.opts.operationType,
    idempotencyKey: args.opts.idempotencyKey,
    requestHash: args.requestHash,
    successStatus: 201,
    resourceType: "chapter_version",
    resourceIdOf: (result) => result.version.id,
    toSnapshot: args.toSnapshot,
    externalEffect: args.externalEffect,
    ...(args.onFinalFailure === undefined ? {} : { onFinalFailure: args.onFinalFailure })
  };
}

// publish / revert 共享的内容安全 failed_final 审计钩子（#99）：命中 ContentSafetyDomainError 时 append 脱敏
// content_safety.blocked 事件（term 仅留 SHA-256 hash，绝不落原文/明文位置，§L4 合规）。由 UoW 的 markFailure
// 在 CAS 命中 marked 后与 failed_final **同事务原子**提交——正常重放不重复审计、ambiguous success 不被误记失败。
// projectId 由钩子体在预校验阶段捕获后经 resolve thunk 带出：命中拦截时必已赋值，缺失即内容安全审计上下文不变量
// 损坏（fail loud，不静默）。publish 与 revert 唯一差异是抛出的 error_code（blocked / revert_blocked），但审计
// 事件对两者同形（都是 L3 commit 门禁拦截、source=commit），故收敛到本单源钩子，杜绝两处复制的漂移。
export function buildContentSafetyAudit(args: {
  readonly ctx: TenantContext;
  readonly requestContext: RequestContext;
  readonly actorType?: "user" | "director";
  /** 只讨论作品时没有目标章，按当前作品登记。 */
  readonly chapterId: ChapterId | null;
  readonly resolveBlockedProjectId: () => ProjectId | null;
}): IdempotentFinalFailureFn {
  return async (tx, error) => {
    if (!(error instanceof ContentSafetyDomainError)) {
      return;
    }
    const projectId = args.resolveBlockedProjectId();
    if (projectId === null) {
      throw chapterWriteInvariant("内容安全失败缺少已预校验的 project_id 审计上下文");
    }
    await tx.eventStore.append({
      tenantId: args.ctx.tenantId,
      projectId,
      kind: "content_safety.blocked",
      actorType: args.actorType ?? "user",
      actorId: args.ctx.userId,
      entityRef:
        args.chapterId === null
          ? { kind: "project", id: projectId }
          : { kind: "chapter", id: args.chapterId },
      payload: {
        source: error.source,
        severity: error.severity,
        blocked_terms_count: error.blockedTermsCount,
        blocked_terms_truncated: error.blockedTermsTruncated,
        blocked_terms_summary: error.blockedTerms.map((blocked) => ({
          term_hash: sha256Hex(blocked.term),
          category: blocked.category,
          severity: blocked.severity,
          retained_occurrence_count: blocked.positions.length
        }))
      },
      traceId: args.requestContext.traceId
    });
  };
}

// publish/revert 的分流策略（差异注入点）。buildVersionTx2Handler 只依赖 VersionEffect 的共同字段编排 tx2 骨架，
// 5 处操作特有逻辑由本 plan 提供（钩子体本身在 chapter-publish.ts / chapter-revert.ts 各自实现后填入 externalEffect）。
export interface VersionWritePlan<E extends VersionEffect> {
  // 外部副作用钩子整体由 plan 提供（读+预校验+gitea I/O 的错误语义 publish/revert 不同——publish 读在独立 PG 事务
  // 纯 final 预校验、revert 取目标正文属 retryable 面——不强行合并）。
  readonly externalEffect: ExternalEffectFn<E, ChapterReviewOperationContext | undefined>;
  // tx2 短路（reused 且版本行已存在）：执行最终并发校验并返回给 applySubmitForReview 的章节现状。
  //   publish → 三锁 clearPublishedDraftIfCurrent；revert → revision SELECT FOR UPDATE（**不碰草稿**）。
  readonly onReusedExisting: (tx: TenantDb, effect: E) => Promise<ChapterRecord>;
  // tx2 step1 写 git_ref（乐观锁）：命中返回更新后章节；未命中（预校验后被真并发改写）实现内部抛对应 final 409。
  //   publish → publishGitRef 三锁 + 未命中再读现状分类；revert → revertGitRef 单锁 + 未命中 revision_conflict。
  readonly applyGitRef: (tx: TenantDb, effect: E) => Promise<ChapterRecord>;
  // tx2 step2 insertVersion 的 source。
  readonly versionSource: ChapterVersionSource;
  // tx2 step3 append 事件（kind + payload 差异）。闭包内自带 ctx/command/opts/requestContext。
  readonly appendEvent: (
    tx: TenantDb,
    effect: E,
    chapterId: ChapterId,
    streamId?: string
  ) => Promise<EventStoreRecord>;
}

// publish/revert 共享的 tx2 原子写骨架（#41）：短路 → 写 git_ref → insertVersion → 事件 → submit_for_review，
// 差异经 plan 注入，使「短路清草稿与否」「三锁/单锁」「事件 kind/payload」「version source」单源，杜绝改一处漏另一处的漂移。
// 只产出 tx2 handler、不自己调 withIdempotentUnitOfWork：UoW 的 options 参数是条件类型 IdempotentUowOptions<R,E>，
// 泛型 E 未解析时条件类型悬着、WithEffect 变体不可赋（#26 的 inference-into-conditional 退化）；故由 publish/revert
// 各自用**具体 E**（PublishEffect/RevertEffect）直接调 withIdempotentUnitOfWork（条件类型即解析），本函数只管共享的 tx2 编排。
export function buildVersionTx2Handler<E extends VersionEffect>(
  ctx: TenantContext,
  requestContext: RequestContext,
  params: {
    readonly versionId: string;
    readonly chapterId: ChapterId;
    readonly commitMessage: string;
    readonly submitForReview: boolean;
    readonly source: "author_publish" | "chapter_revert";
    readonly idempotencyKey: string;
    readonly onRequest: (requestId: UUIDv7) => void;
    readonly plan: VersionWritePlan<E>;
  }
): (tx: TenantDb, effect: E) => Promise<ChapterPublishResult> {
  const { versionId, chapterId, commitMessage, submitForReview, plan } = params;
  const requestReview = async (tx: TenantDb, chapter: ChapterRecord, effect: E, cause: EventStoreRecord) => {
    if (!submitForReview) return chapter;
    if (effect.reviewBasis === null || chapter.gitRef !== effect.sha)
      throw chapterWriteInvariant("提交审核缺少匹配的冻结基线或章节版本");
    const finalChapter = await applySubmitForReview({
      tx,
      ctx,
      requestContext,
      chapter,
      submitForReview,
      projectId: effect.projectId,
      streamId: cause.streamId
    });
    const request = await appendAutoReviewRequest({
      tx,
      ctx,
      requestContext,
      chapter: finalChapter,
      source: params.source,
      basis: effect.reviewBasis,
      cause
    });
    params.onRequest(request.eventId);
    return finalChapter;
  };
  // ── tx2：业务原子写（§4.2 / §6.1）。effect = 钩子产出 ──
  return async (tx, effect) => {
    // 与侧栏保存、确认关联同序。先锁章再核对安排，否则侧栏升级 Rule 锁时会和版本写章互等。
    await requireOwningProject(tx, effect.projectId, chapterId, "share");
    const locked = await tx.chapters.lockChapterForDraftWrite(chapterId);
    if (locked?.projectId !== effect.projectId)
      throw new DomainError("chapter.not_found", { params: { chapter_id: chapterId } });
    if (!submitForReview) {
      await requireReviewedCurrentRule(tx, locked, true);
    } else if (effect.reviewBasis !== null) {
      if ((await linkStatus(tx, locked, effect.reviewBasis.rule_id)) === "conflict")
        throw new DomainError("rule.not_found", { params: { rule_id: effect.reviewBasis.rule_id } });
    }
    // step0 无变化短路（D10 / review #1）：reused 且版本行已存在 → 不新增版本/事件，按操作语义收口后返回既有版本。
    if (effect.versionAction !== "created") {
      const existing = await tx.chapterVersions.findByGitRef(chapterId, effect.sha);
      if (existing !== null) {
        const chapter = await plan.onReusedExisting(tx, effect);
        // 无变化也要兑现 submit_for_review 迁移（否则「点了重新提交审核却没进审核流」静默失败，review P1）。
        let finalChapter = chapter;
        if (submitForReview) {
          const payload = ChapterReviewResubmittedV1Schema.parse({
            chapter_id: chapter.id,
            git_ref: effect.sha,
            source: params.source,
            idempotency_key: params.idempotencyKey
          });
          const cause = await tx.eventStore.append({
            tenantId: ctx.tenantId,
            projectId: effect.projectId,
            kind: "chapter.review_resubmitted",
            streamId: await reviewSubmissionStream(tx, chapter),
            kindVersion: 1,
            actorType: "user",
            actorId: ctx.userId,
            entityRef: { kind: "chapter", id: chapter.id },
            gitRef: effect.sha,
            payload,
            traceId: requestContext.traceId
          });
          finalChapter = await requestReview(tx, chapter, effect, cause);
        }
        return { chapter: finalChapter, version: existing, commitMessage };
      }
      if (effect.versionAction === "reuse_reviewing_version")
        throw chapterWriteInvariant("在审 git_ref 缺少已登记版本，补登会使原审核请求失效");
      // 普通提交 reused 但无版本行 → §3.5-③ 崩溃自愈：复用 SHA 正常补登版本行 + 事件，落入 step1–4。
    }
    // step1 写 git_ref（乐观锁；命中返回更新后主行，未命中由 plan 抛 final 409，残留 commit 交对账）。
    const updated = await plan.applyGitRef(tx, effect);
    // step2 insertVersion（append-only；note=null：commit message 另存事件/Gitea）。此时 step1 对 chapter 的更新只存在于
    // 尚未提交的 tx2；若唯一约束撞车，整笔事务会回滚，当前事务里的 chapter 已不是可对外宣称的 committed current。
    // 因此不能伪装成 revision/git_ref 409，只能作为确定性内部不变量错误记 final 500，并保留原始 cause。
    let version: ChapterVersionRecord;
    try {
      version = await tx.chapterVersions.insertVersion({
        id: versionId,
        tenantId: ctx.tenantId,
        projectId: effect.projectId,
        chapterId,
        gitRef: effect.sha,
        source: plan.versionSource,
        note: null,
        createdByUserId: ctx.userId
      });
    } catch (err) {
      if (err instanceof RepositoryConflictError && err.code === "chapter.git_ref_conflict") {
        throw new DomainError("system.unknown", {
          message: "insertVersion 唯一约束冲突：无法从将回滚的 tx2 构造可信 committed current",
          cause: err
        });
      }
      throw err;
    }
    // step3 append 事件（与业务行同事务原子，§7.2）。
    const streamId = submitForReview ? await reviewSubmissionStream(tx, updated) : undefined;
    const cause = await plan.appendEvent(tx, effect, updated.id, streamId);
    // step4 submit_for_review 迁移（与短路分支共用 helper）。
    // insertVersion 把刚登记的准确版本写回原章。未送审时也要返回同一事务的最终行。
    const finalChapter = submitForReview
      ? await requestReview(tx, updated, effect, cause)
      : await requireVisibleChapter(tx, chapterId);
    if (finalChapter.currentVersionId !== version.id) throw chapterWriteInvariant("正式版本与章节登记不一致");
    return { chapter: finalChapter, version, commitMessage };
  };
}

// 创建章节（§8.2）：校验父项目属租户 → UoW 单事务写 chapters + append chapter.created。
// 与 publish/revert 的版本写不同（无 Gitea 副作用、无版本行），故不走 buildVersionTx2Handler，独立实现。
export function createChapterOp(
  deps: Readonly<ChapterWriteDeps>,
  ctx: TenantContext,
  requestContext: RequestContext,
  command: Readonly<CreateChapterCommand>,
  opts: CommandContext
): Promise<IdempotentOutcome<ChapterRecord>> {
  const chapterId = createUuidV7();
  // volume_id / rule_id 的缺省与 null 均是同一 API 语义，必须在幂等 hash 前归一化。
  const requestHash = computeRequestHash(opts.operationType, {
    ...command,
    volumeId: command.volumeId ?? null,
    ruleId: command.ruleId ?? null
  });
  const compatibleRequestHashes = legacyCreateChapterRequestHashes(opts.operationType, command, requestHash);
  return deps.withIdempotentUnitOfWork(
    ctx,
    {
      operationType: opts.operationType,
      idempotencyKey: opts.idempotencyKey,
      requestHash,
      compatibleRequestHashes,
      successStatus: 201,
      resourceType: "chapter",
      resourceIdOf: (chapter) => chapter.id,
      toSnapshot: deps.toChapterSnapshot
    },
    async (tx) => {
      // 校验父项目属当前 tenant（RLS + service 双保险）：不存在 / 软删 / 跨租户 RLS 返 null → project.not_found。
      // 先锁作品再分配内部定位，避免并发建章持有外键锁后反向升级目录锁。
      const project = await tx.projects.lockActiveProjectById(command.projectId, "update");
      if (project?.deletedAt !== null) {
        throw new DomainError("project.not_found", { params: { project_id: command.projectId } });
      }
      const useDefaultVolume = command.volumeId === undefined || command.volumeId === null;
      const volume = useDefaultVolume
        ? await tx.volumes.findDefaultByProject(command.projectId)
        : await tx.volumes.findActiveById(command.volumeId);
      if (volume === null && useDefaultVolume) {
        throw new DomainError("system.unknown", {
          message: `项目 ${command.projectId} 缺少 active 默认卷，违反项目创建/迁移不变量`
        });
      }
      if (volume?.projectId !== command.projectId) {
        throw new DomainError("volume.not_found", {
          params: {
            project_id: command.projectId,
            volume_id: command.volumeId ?? null
          }
        });
      }

      const ruleId = command.ruleId ?? null;
      if (ruleId !== null) {
        const rule = await tx.rules.findRuleById(ruleId);
        if (
          rule?.projectId !== command.projectId ||
          rule.chapterNumber !== command.chapterNumber ||
          rule.volumeId !== volume.id ||
          (await tx.materials.links(command.projectId, ruleId)).length > 0
        ) {
          throw new DomainError("rule.not_found", { params: { rule_id: ruleId } });
        }
      }
      let chapter: ChapterRecord;
      try {
        chapter = await tx.chapters.insertChapter({
          id: chapterId,
          tenantId: ctx.tenantId,
          projectId: command.projectId,
          volumeId: volume.id,
          chapterNumber: command.chapterNumber,
          title: command.title
        });
      } catch (err) {
        // 章节号唯一冲突（repo 稳定码）→ domain 终态错误（final）：同 key+hash 重放原 409；非该冲突码则原样上抛。
        translateRepositoryConflict(err, "chapter.number_conflict", "chapter.number_conflict", {
          chapter_number: command.chapterNumber
        });
        throw err;
      }
      await tx.eventStore.append({
        tenantId: ctx.tenantId,
        projectId: command.projectId,
        kind: "chapter.created",
        kindVersion: 2,
        actorType: "user",
        actorId: ctx.userId,
        entityRef: { kind: "chapter", id: chapterId },
        payload: {
          chapter_id: chapterId,
          project_id: command.projectId,
          volume_id: volume.id,
          rule_id: ruleId,
          chapter_number: command.chapterNumber,
          title: command.title
        },
        traceId: requestContext.traceId
      });
      return chapter;
    }
  );
}
