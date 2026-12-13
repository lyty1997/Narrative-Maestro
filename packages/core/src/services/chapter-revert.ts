/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：实现章节回退流程及其业务不变量。
 */

/**
 * 章节 revert 操作（A.11-P5 / §6）（#41 从 chapter-service.ts 抽出，与 publish 分文件）。
 *
 * revert ≠ git reset（D6）：把 targetSha 历史版本正文作为**新前向 commit** 重提 → 新 SHA + chapter.reverted。
 * 钩子内读 + 预校验主行 revision（revert 错误面仅 revision_conflict，不碰草稿锁）+ 取目标正文 + Gitea commit；
 * tx2（共享 buildVersionTx2Handler）用 revertGitRef（仅主行锁、**不碰草稿**，与 publish 的 D10 关键区别）+
 * chapter_versions(source=revert) + chapter.reverted。差异经 VersionWritePlan 注入，共享骨架见 chapter-version-write.ts。
 */
import { createUuidV7 } from "@narrative-maestro/shared";

import type { CommandContext, ProjectId, RequestContext, TenantContext } from "../context.ts";
import type { IdempotentOutcome } from "../db/transaction.ts";
import type { RevertChapterCommand } from "../domain/commands.ts";
import { ContentSafetyDomainError, DomainError } from "../errors.ts";
import { chapterWriteInvariant, chapterRevisionConflict } from "./chapter-conflict.ts";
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
  type RevertEffect,
  type VersionWritePlan
} from "./chapter-version-write.ts";
import { sha256Hex } from "./content-hash.ts";
import { parseContentSafetyResult } from "./content-safety-service.ts";
import type { GetFileResult } from "./git-content-store.ts";
import { computeRequestHash } from "./request-hash.ts";
import {
  decodeChapterReviewContext,
  prepareChapterReviewContext,
  validateChapterReviewBasis
} from "./chapter-review-basis.ts";
import type { ChapterReviewOperationContext } from "./chapter-review-basis.ts";
import { wakeAutoReviewAfterCommit } from "./auto-review-trigger.ts";
import type { UUIDv7 } from "@narrative-maestro/shared";

export async function revertChapter(
  deps: Readonly<ChapterWriteDeps>,
  ctx: TenantContext,
  requestContext: RequestContext,
  command: Readonly<RevertChapterCommand>,
  opts: CommandContext
): Promise<IdempotentOutcome<ChapterPublishResult>> {
  // 版本行主键事务外预生成（同 publish）；成功 resource_id 由实际结果提取，短路记录既有 version.id。
  const versionId = createUuidV7();
  const requestHash = computeRequestHash(opts.operationType, command);
  if (
    command.submitForReview &&
    command.reviewRuleId === undefined &&
    command.reviewRuleRevision === undefined
  )
    return replayLegacyVersion(deps, ctx, opts, requestHash);
  // 每次 revert 调用独占的审计上下文；仅内容安全命中时赋值，由 UoW 的 failed_final 事务消费（同 publish）。
  let blockedProjectId: ProjectId | null = null;
  let wakeRequestId: UUIDv7 | undefined;
  const plan: VersionWritePlan<RevertEffect> = {
    // ── 外部副作用钩子（§6.1）：读 + 预校验主行 revision + 取目标正文 + commitFile ──
    externalEffect: async (effectCtx, operationContext) => {
      // ① 读 + 预校验（只读短事务）：仅校主行 revision（revert 错误面只含 revision_conflict，不碰草稿锁）。
      const read = await deps.withTenantTransaction(effectCtx, async (tx) => {
        const chapter = await requireVisibleChapter(tx, command.chapterId);
        // 冲突也可能携带当前快照。先核实归属项目可见，不让失效项目返回章节或私稿。
        const project = await requireOwningProject(tx, chapter.projectId, command.chapterId);
        if (chapter.revision !== command.chapterRevision) {
          // commit 前拒（无 Gitea 孤儿）；revert 唯一冲突类型。
          throw await chapterRevisionConflict(
            deps.toChapterConflictCurrent,
            ctx,
            tx,
            chapter,
            command.chapterRevision
          );
        }
        // submit_for_review 状态前置也在 commit 前校验（同 publish §3.5-①）：非法迁移在此拒，避免 commit 后才发现产生孤儿。
        if (command.submitForReview && !chapterTransitionAllowed(chapter.status, "REVIEWING")) {
          throw new DomainError("chapter.invalid_transition", {
            params: { from_status: chapter.status, to_status: "REVIEWING" }
          });
        }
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
          gitRepoPath: project.gitRepoPath,
          chapterNumber: chapter.chapterNumber,
          fromGitRef: chapter.gitRef, // revert 前的发布线 SHA（事件 from_git_ref 留痕；无发布版本时 null）
          reviewBasis
        };
      });
      const filePath = buildChapterFilePath(read.chapterNumber);
      // ② 取目标版本正文（getFile by targetSha）：与 commit 同属「副作用可能已发生」的 retryable 面（idempotencyFinal:false）——
      // 不同于 publish 的 read 阶段（独立 PG 事务、纯 final 预校验），故此处单独 retryable 包装、**不用 callGitea**（那是 final）。
      // null（404）= 目标版本不存在 → version_not_found（commit 前拒）。注：此读取「目标版本正文」，与 commit 内部读的 HEAD 是两个不同 ref，不可省。
      let target: GetFileResult | null;
      try {
        target = await deps.gitContentStore.getFile(read.gitRepoPath, filePath, command.targetSha);
      } catch (err) {
        if (err instanceof DomainError) throw err;
        throw new DomainError("gitea.unavailable", {
          idempotencyFinal: false,
          message: "Gitea 提交 / 读取失败（revert）",
          cause: err
        });
      }
      if (target === null) {
        throw new DomainError("gitea.version_not_found", {
          params: { chapter_id: command.chapterId, sha: command.targetSha }
        });
      }
      // ③ L3 内容安全（#99，与 publish §3.2 对齐）：把目标历史正文当新前向 commit 前，必须过同一 commit 门禁——
      // 否则黑名单扩充后 / 门禁上线前发布过（从未扫描）的旧版本，revert 回去会让违禁内容重新进入已发布 git_ref
      // 且无 content_safety.blocked 审计。命中在任何 Gitea 写（commitFile）之前终止；用 revert 专属 error_code
      // (content_safety.revert_blocked) 驱动前端"改选其他版本 / 从当前正文重编发布"引导（见 ContentSafetyDomainError）。
      const safetyResult = parseContentSafetyResult(
        await deps.contentSafetyService.check(target.content, "commit")
      );
      if (!safetyResult.ok) {
        blockedProjectId = read.projectId;
        throw new ContentSafetyDomainError("commit", safetyResult, "content_safety.revert_blocked");
      }
      // ④ content_hash(目标正文)；⑤ commitFile + change_size（把目标正文作为新前向 commit 重提；== 当前 HEAD → reused）。
      const contentHash = sha256Hex(target.content);
      const measure = await commitAndMeasureChange(deps.gitContentStore, {
        chapter: read.chapter,
        gitRepoPath: read.gitRepoPath,
        filePath,
        content: target.content,
        contentHash,
        message: command.commitMessage,
        author: buildCommitAuthor(effectCtx),
        failureMessage: "Gitea 提交 / 读取失败（revert）"
      });
      return {
        ...measure,
        contentHash,
        projectId: read.projectId,
        fromGitRef: read.fromGitRef,
        reviewBasis: read.reviewBasis
      };
    },
    // 短路：持行锁做最终 revision 校验；**不清草稿、不写主行**。匹配现状供 submit_for_review 使用。
    onReusedExisting: async (tx) => {
      const locked = await tx.chapters.lockChapterRevision({
        chapterId: command.chapterId,
        expectedRevision: command.chapterRevision
      });
      if (locked !== null) return locked;
      const current = await requireVisibleChapter(tx, command.chapterId);
      if (current.revision !== command.chapterRevision) {
        throw await chapterRevisionConflict(
          deps.toChapterConflictCurrent,
          ctx,
          tx,
          current,
          command.chapterRevision
        );
      }
      throw chapterWriteInvariant(
        "lockChapterRevision 返回 null，但同事务重读后 revision 仍与 expected 匹配"
      );
    },
    // step1 revertGitRef：仅主行 revision 锁，set git_ref + revision+1，不碰草稿（§6.3）；未命中 → final revision_conflict，残留 commit 交对账。
    applyGitRef: async (tx, effect) => {
      const reverted = await tx.chapters.revertGitRef({
        chapterId: command.chapterId,
        gitRef: effect.sha,
        expectedRevision: command.chapterRevision
      });
      if (reverted === null) {
        const current = await requireVisibleChapter(tx, command.chapterId);
        if (current.revision !== command.chapterRevision) {
          throw await chapterRevisionConflict(
            deps.toChapterConflictCurrent,
            ctx,
            tx,
            current,
            command.chapterRevision
          );
        }
        throw chapterWriteInvariant("revertGitRef 返回 null，但同事务重读后 revision 仍与 expected 匹配");
      }
      return reverted;
    },
    versionSource: "revert", // source=revert（回退新 commit）
    // step3 append chapter.reverted（同构 + revert 专属 target_sha/from_git_ref，§6.2）。
    appendEvent: (tx, effect, chapterId, streamId) =>
      tx.eventStore.append({
        tenantId: ctx.tenantId,
        projectId: effect.projectId,
        kind: "chapter.reverted",
        ...(streamId === undefined ? {} : { streamId }),
        actorType: "user",
        actorId: ctx.userId,
        entityRef: { kind: "chapter", id: chapterId },
        gitRef: effect.sha,
        payload: {
          git_ref: effect.sha,
          target_sha: command.targetSha,
          from_git_ref: effect.fromGitRef,
          idempotency_key: opts.idempotencyKey,
          commit_message: command.commitMessage,
          content_hash: effect.contentHash,
          change_size: effect.changeSize
        },
        traceId: requestContext.traceId
      })
  };
  // 具体 E=RevertEffect 直接调 UoW（条件类型即解析）。
  const commonOptions = buildVersionUowOptions<RevertEffect>({
    opts,
    requestHash,
    toSnapshot: deps.toChapterVersionSnapshot,
    externalEffect: (effectCtx) => plan.externalEffect(effectCtx, undefined),
    // failed_final 时脱敏审计 content_safety.blocked（与 publish 共享单源钩子，#99）——revert 命中
    // content_safety.revert_blocked 同为 ContentSafetyDomainError，审计事件与 publish 拦截同形（source=commit）。
    onFinalFailure: buildContentSafetyAudit({
      ctx,
      requestContext,
      chapterId: command.chapterId,
      resolveBlockedProjectId: () => blockedProjectId
    })
  });
  const handler = buildVersionTx2Handler<RevertEffect>(ctx, requestContext, {
    versionId,
    chapterId: command.chapterId,
    commitMessage: command.commitMessage,
    submitForReview: command.submitForReview,
    source: "chapter_revert",
    idempotencyKey: opts.idempotencyKey,
    onRequest: (requestId) => {
      wakeRequestId = requestId;
    },
    plan
  });
  const outcome = command.submitForReview
    ? await deps.withIdempotentUnitOfWork<ChapterPublishResult, RevertEffect, ChapterReviewOperationContext>(
        ctx,
        {
          ...commonOptions,
          operationContext: {
            initialValue: await prepareChapterReviewContext(
              deps.withTenantTransaction,
              ctx,
              "chapter.revert",
              command,
              opts
            ),
            decode: (value) => decodeChapterReviewContext(value, "chapter.revert", command)
          },
          externalEffect: plan.externalEffect
        },
        handler
      )
    : await deps.withIdempotentUnitOfWork<ChapterPublishResult, RevertEffect>(ctx, commonOptions, handler);
  if (!outcome.replayed && wakeRequestId !== undefined)
    await wakeAutoReviewAfterCommit(deps.autoReviewWakeSink, wakeRequestId, deps.onBackgroundError);
  return outcome;
}
