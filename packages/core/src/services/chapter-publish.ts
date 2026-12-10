/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：实现章节发布流程及其业务不变量。
 */

/**
 * 章节 publish 操作（A.11-P3 / §8.3）（#41 从 chapter-service.ts 抽出，与 revert 分文件）。
 *
 * 钩子内读 L2 草稿 + 预校验三锁（主行 revision > base git_ref > draft_revision）+ Gitea commit（content_hash 幂等）；
 * tx2（共享 buildVersionTx2Handler）原子写 publishGitRef（三锁）+ chapter_versions(source=author) + chapter.published，
 * 短路时清 L2 草稿（D10）。差异经 VersionWritePlan 注入，共享骨架见 chapter-version-write.ts。
 */
import { createUuidV7 } from "@narrative-maestro/shared";

import type { CommandContext, ProjectId, RequestContext, TenantContext } from "../context.ts";
import type { IdempotentOutcome, TenantDb } from "../db/transaction.ts";
import type { PublishChapterCommand } from "../domain/commands.ts";
import type { ChapterRecord } from "../domain/records.ts";
import { ContentSafetyDomainError, DomainError } from "../errors.ts";
import {
  chapterWriteInvariant,
  makeChapterConflictError,
  chapterRevisionConflict,
  type ChapterConflictCurrentMapper
} from "./chapter-conflict.ts";
import {
  buildChapterFilePath,
  buildCommitAuthor,
  type ChapterPublishResult,
  chapterTransitionAllowed,
  commitAndMeasureChange,
  requireOwningProject,
  requireVisibleChapter
} from "./chapter-service-support.ts";
import {
  buildContentSafetyAudit,
  buildVersionTx2Handler,
  buildVersionUowOptions,
  replayLegacyVersion,
  type ChapterWriteDeps,
  type PublishEffect,
  type VersionWritePlan
} from "./chapter-version-write.ts";
import { sha256Hex } from "./content-hash.ts";
import { parseContentSafetyResult } from "./content-safety-service.ts";
import { computeRequestHash } from "./request-hash.ts";
import {
  decodeChapterReviewContext,
  prepareChapterReviewContext,
  validateChapterReviewBasis
} from "./chapter-review-basis.ts";
import type { ChapterReviewOperationContext } from "./chapter-review-basis.ts";
import { wakeAutoReviewAfterCommit } from "./auto-review-trigger.ts";
import type { UUIDv7 } from "@narrative-maestro/shared";

// 三锁失配 → 对应 409 ConflictDomainError(final)；全中返 null。优先级：主行 revision > base git_ref > draft_revision。
// 既用于钩子内预校验（commit 前拒、无孤儿），也用于 tx2 publishGitRef 返 null 时再读现状定错误码（§3.5-④）。
async function classifyPublishConflict(
  ctx: TenantContext,
  tx: TenantDb,
  toCurrent: ChapterConflictCurrentMapper,
  command: Readonly<PublishChapterCommand>,
  chapter: Readonly<ChapterRecord>
): Promise<ReturnType<typeof makeChapterConflictError> | null> {
  if (chapter.revision !== command.chapterRevision) {
    return chapterRevisionConflict(toCurrent, ctx, tx, chapter, command.chapterRevision);
  }
  if (chapter.gitRef !== command.baseGitRef) {
    return makeChapterConflictError(toCurrent, {
      code: "chapter.git_ref_conflict",
      chapter,
      expectedGitRef: command.baseGitRef,
      actualGitRef: chapter.gitRef
    });
  }
  if (chapter.draftRevision !== command.draftRevision) {
    return makeChapterConflictError(toCurrent, {
      code: "chapter.draft_revision_conflict",
      chapter,
      expectedRevision: command.draftRevision
    });
  }
  return null;
}

export async function publishChapter(
  deps: Readonly<ChapterWriteDeps>,
  ctx: TenantContext,
  requestContext: RequestContext,
  command: Readonly<PublishChapterCommand>,
  opts: CommandContext
): Promise<IdempotentOutcome<ChapterPublishResult>> {
  // 版本行主键事务外预生成；成功 resource_id 由实际结果提取，无变化短路会记录既有 version.id。
  const versionId = createUuidV7();
  const requestHash = computeRequestHash(opts.operationType, command);
  if (
    command.submitForReview &&
    command.reviewRuleId === undefined &&
    command.reviewRuleRevision === undefined
  )
    return replayLegacyVersion(deps, ctx, opts, requestHash);
  // 每次 publish 调用独占的审计上下文；仅扫描命中时赋值，并由 UoW 的 failed_final 事务消费。
  let blockedProjectId: ProjectId | null = null;
  let wakeRequestId: UUIDv7 | undefined;
  const plan: VersionWritePlan<PublishEffect> = {
    // ── 外部副作用钩子（P1 §3.2）：tx1 提交后、tx2 前——读草稿 + 预校验三锁 + commitFile ──
    externalEffect: async (effectCtx, operationContext) => {
      // ① 读 + 预校验（只读短事务，§4.1 step1）：stale 客户端在此被 final 拒，commit 前拒、无 Gitea 孤儿。
      const read = await deps.withTenantTransaction(effectCtx, async (tx) => {
        const chapter = await requireVisibleChapter(tx, command.chapterId);
        const conflict = await classifyPublishConflict(
          ctx,
          tx,
          deps.toChapterConflictCurrent,
          command,
          chapter
        );
        if (conflict !== null) throw conflict;
        // submit_for_review 的状态前置也在 commit 前校验（§3.5-①）：非法迁移在此 final 拒，避免「commit 已落、
        // tx2 step4 才发现状态不可迁」产生 Gitea 孤儿。tx2 step4 用 publish 后现状再校一次（防御）。
        if (command.submitForReview && !chapterTransitionAllowed(chapter.status, "REVIEWING")) {
          throw new DomainError("chapter.invalid_transition", {
            params: { from_status: chapter.status, to_status: "REVIEWING" }
          });
        }
        if (chapter.draftContentTemp === null) {
          // M1：无 L2 草稿可发布（§4.1 step1）。saveDraft 落地后此分支即「无草稿不可发」常态校验。
          throw new DomainError("chapter.not_found", {
            message: "无草稿可发布（M1 无 draft_content_temp）",
            params: { chapter_id: command.chapterId }
          });
        }
        // 项目软删 / 不存在 → 章节不可发布（按 not_found 统一对外，见 requireOwningProject）。
        const project = await requireOwningProject(tx, chapter.projectId, command.chapterId);
        const reviewBasis = await validateChapterReviewBasis({
          tx,
          chapter,
          command,
          context: operationContext,
          toRuleConflictCurrent: deps.toRuleConflictCurrent
        });
        return {
          chapter: { id: chapter.id, status: chapter.status, gitRef: chapter.gitRef },
          projectId: chapter.projectId,
          gitRepoPath: project.gitRepoPath, // 权威取 projects.git_repo_path（不硬编码 repos/{id} 约定）
          content: chapter.draftContentTemp, // 回调内已判非空 → 收窄为 string 带出
          chapterNumber: chapter.chapterNumber,
          reviewBasis
        };
      });
      // ② L3 内容安全：严格校验可替换实现的返回契约。命中在任何 Gitea 读/写之前终止。
      const safetyResult = parseContentSafetyResult(
        await deps.contentSafetyService.check(read.content, "commit")
      );
      if (!safetyResult.ok) {
        blockedProjectId = read.projectId;
        throw new ContentSafetyDomainError("commit", safetyResult);
      }
      // ③ content_hash；④⑤ commitFile + change_size（commitAndMeasureChange 内部读 HEAD 带出 previousContentLength）。
      const filePath = buildChapterFilePath(read.chapterNumber);
      const contentHash = sha256Hex(read.content);
      const measure = await commitAndMeasureChange(deps.gitContentStore, {
        chapter: read.chapter,
        gitRepoPath: read.gitRepoPath,
        filePath,
        content: read.content,
        contentHash,
        message: command.commitMessage,
        author: buildCommitAuthor(effectCtx),
        failureMessage: "Gitea 提交 / 读取失败"
      });
      return {
        ...measure,
        contentHash,
        projectId: read.projectId,
        reviewBasis: read.reviewBasis
      };
    },
    // 短路：三锁原子重验后清 L2 草稿（D10/#74）；不动主行 → cleared.revision 供 submit_for_review 用。
    onReusedExisting: async (tx) => {
      const cleared = await tx.chapters.clearPublishedDraftIfCurrent({
        chapterId: command.chapterId,
        expectedRevision: command.chapterRevision,
        expectedDraftRevision: command.draftRevision,
        expectedBaseGitRef: command.baseGitRef
      });
      if (cleared === null) {
        const current = await requireVisibleChapter(tx, command.chapterId);
        const conflict = await classifyPublishConflict(
          ctx,
          tx,
          deps.toChapterConflictCurrent,
          command,
          current
        );
        if (conflict !== null) throw conflict;
        throw chapterWriteInvariant(
          "clearPublishedDraftIfCurrent 返回 null，但同事务重读后三把乐观锁仍全部匹配"
        );
      }
      return cleared;
    },
    // step1 publishGitRef 三锁原子（§4.2）；未命中 = commit 后被真并发改写（§3.5-④）→ 再读现状分类 final 409，残留 commit 交对账。
    applyGitRef: async (tx, effect) => {
      const published = await tx.chapters.publishGitRef({
        chapterId: command.chapterId,
        gitRef: effect.sha,
        expectedRevision: command.chapterRevision,
        expectedDraftRevision: command.draftRevision,
        expectedBaseGitRef: command.baseGitRef
      });
      if (published === null) {
        const current = await requireVisibleChapter(tx, command.chapterId);
        const conflict = await classifyPublishConflict(
          ctx,
          tx,
          deps.toChapterConflictCurrent,
          command,
          current
        );
        if (conflict !== null) throw conflict;
        throw chapterWriteInvariant("publishGitRef 返回 null，但同事务重读后三把乐观锁仍全部匹配");
      }
      return published;
    },
    versionSource: "author", // source=author（用户 publish）
    // step3 append chapter.published。
    appendEvent: (tx, effect, chapterId, streamId) =>
      tx.eventStore.append({
        tenantId: ctx.tenantId,
        projectId: effect.projectId,
        kind: "chapter.published",
        ...(streamId === undefined ? {} : { streamId }),
        actorType: "user",
        actorId: ctx.userId,
        entityRef: { kind: "chapter", id: chapterId },
        gitRef: effect.sha,
        payload: {
          git_ref: effect.sha,
          idempotency_key: opts.idempotencyKey,
          commit_message: command.commitMessage,
          content_hash: effect.contentHash,
          change_size: effect.changeSize
        },
        traceId: requestContext.traceId
      })
  };
  // 具体 E=PublishEffect 直接调 UoW（条件类型即解析，见 buildVersionTx2Handler 注释）。
  const commonOptions = buildVersionUowOptions<PublishEffect>({
    opts,
    requestHash,
    toSnapshot: deps.toChapterVersionSnapshot,
    externalEffect: (effectCtx) => plan.externalEffect(effectCtx, undefined),
    // failed_final 时脱敏审计 content_safety.blocked（与 revert 共享单源钩子，#99）。
    onFinalFailure: buildContentSafetyAudit({
      ctx,
      requestContext,
      chapterId: command.chapterId,
      resolveBlockedProjectId: () => blockedProjectId
    })
  });
  const handler = buildVersionTx2Handler<PublishEffect>(ctx, requestContext, {
    versionId,
    chapterId: command.chapterId,
    commitMessage: command.commitMessage,
    submitForReview: command.submitForReview,
    source: "author_publish",
    idempotencyKey: opts.idempotencyKey,
    onRequest: (requestId) => {
      wakeRequestId = requestId;
    },
    plan
  });
  const outcome = command.submitForReview
    ? await deps.withIdempotentUnitOfWork<ChapterPublishResult, PublishEffect, ChapterReviewOperationContext>(
        ctx,
        {
          ...commonOptions,
          operationContext: {
            initialValue: await prepareChapterReviewContext(
              deps.withTenantTransaction,
              ctx,
              "chapter.publish",
              command,
              opts
            ),
            decode: (value) => decodeChapterReviewContext(value, "chapter.publish", command)
          },
          externalEffect: plan.externalEffect
        },
        handler
      )
    : await deps.withIdempotentUnitOfWork<ChapterPublishResult, PublishEffect>(ctx, commonOptions, handler);
  if (!outcome.replayed && wakeRequestId !== undefined)
    await wakeAutoReviewAfterCommit(deps.autoReviewWakeSink, wakeRequestId, deps.onBackgroundError);
  return outcome;
}
