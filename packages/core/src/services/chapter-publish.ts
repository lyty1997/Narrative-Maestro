/**
 * 章节 publish 操作（A.11-P3 / §8.3）（#41 从 chapter-service.ts 抽出，与 revert 分文件）。
 *
 * 钩子内读 L2 草稿 + 预校验三锁（主行 revision > base git_ref > draft_revision）+ Gitea commit（content_hash 幂等）；
 * tx2（共享 buildVersionTx2Handler）原子写 publishGitRef（三锁）+ chapter_versions(source=author) + chapter.published，
 * 短路时清 L2 草稿（D10）。差异经 VersionWritePlan 注入，共享骨架见 chapter-version-write.ts。
 */
import { createUuidV7 } from "@narrative-maestro/shared";

import type { CommandContext, RequestContext, TenantContext } from "../context.ts";
import type { IdempotentOutcome } from "../db/transaction.ts";
import type { PublishChapterCommand } from "../domain/commands.ts";
import type { ChapterRecord } from "../domain/records.ts";
import { DomainError } from "../errors.ts";
import {
  chapterWriteInvariant,
  makeChapterConflictError,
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
  buildVersionTx2Handler,
  buildVersionUowOptions,
  type ChapterWriteDeps,
  type PublishEffect,
  type VersionWritePlan
} from "./chapter-version-write.ts";
import { sha256Hex } from "./content-hash.ts";
import { computeRequestHash } from "./request-hash.ts";

// 三锁失配 → 对应 409 ConflictDomainError(final)；全中返 null。优先级：主行 revision > base git_ref > draft_revision。
// 既用于钩子内预校验（commit 前拒、无孤儿），也用于 tx2 publishGitRef 返 null 时再读现状定错误码（§3.5-④）。
function classifyPublishConflict(
  toCurrent: ChapterConflictCurrentMapper,
  command: Readonly<PublishChapterCommand>,
  chapter: Readonly<ChapterRecord>
): ReturnType<typeof makeChapterConflictError> | null {
  if (chapter.revision !== command.chapterRevision) {
    return makeChapterConflictError(toCurrent, {
      code: "chapter.revision_conflict",
      chapter,
      expectedRevision: command.chapterRevision
    });
  }
  if (chapter.gitRef !== command.baseGitRef) {
    return makeChapterConflictError(toCurrent, {
      code: "chapter.git_ref_conflict",
      chapter,
      expectedGitRef: command.baseGitRef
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

export function publishChapter(
  deps: Readonly<ChapterWriteDeps>,
  ctx: TenantContext,
  requestContext: RequestContext,
  command: Readonly<PublishChapterCommand>,
  opts: CommandContext
): Promise<IdempotentOutcome<ChapterPublishResult>> {
  // 版本行主键事务外预生成（resourceId 审计/索引用）。无变化短路返回既有版本（id≠versionId），但 resourceId 仅审计、replay 以快照为准。
  const versionId = createUuidV7();
  const requestHash = computeRequestHash(opts.operationType, command);
  const plan: VersionWritePlan<PublishEffect> = {
    // ── 外部副作用钩子（P1 §3.2）：tx1 提交后、tx2 前——读草稿 + 预校验三锁 + commitFile ──
    externalEffect: async (effectCtx) => {
      // ① 读 + 预校验（只读短事务，§4.1 step1）：stale 客户端在此被 final 拒，commit 前拒、无 Gitea 孤儿。
      const read = await deps.withTenantTransaction(effectCtx, async (tx) => {
        const chapter = await requireVisibleChapter(tx, command.chapterId);
        const conflict = classifyPublishConflict(deps.toChapterConflictCurrent, command, chapter);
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
        return {
          projectId: chapter.projectId,
          gitRepoPath: project.gitRepoPath, // 权威取 projects.git_repo_path（不硬编码 repos/{id} 约定）
          content: chapter.draftContentTemp, // 回调内已判非空 → 收窄为 string 带出
          chapterNumber: chapter.chapterNumber
        };
      });
      // ② content_hash；③④ commitFile + change_size（commitAndMeasureChange 内部读 HEAD 带出 previousContentLength）。
      const filePath = buildChapterFilePath(read.chapterNumber);
      const contentHash = sha256Hex(read.content);
      const measure = await commitAndMeasureChange(deps.gitContentStore, {
        gitRepoPath: read.gitRepoPath,
        filePath,
        content: read.content,
        contentHash,
        message: command.commitMessage,
        author: buildCommitAuthor(effectCtx),
        failureMessage: "Gitea 提交 / 读取失败"
      });
      return {
        sha: measure.sha,
        reused: measure.reused,
        contentHash,
        changeSize: measure.changeSize,
        projectId: read.projectId
      };
    },
    // 短路：清 L2 草稿（D10）。clearPublishedDraft 不动主行 → 返回的 cleared.revision 供 submit_for_review 用。
    onReusedExisting: async (tx) => {
      const cleared = await tx.chapters.clearPublishedDraft({
        chapterId: command.chapterId,
        expectedDraftRevision: command.draftRevision
      });
      if (cleared === null) {
        const current = await requireVisibleChapter(tx, command.chapterId);
        if (current.draftRevision !== command.draftRevision) {
          throw makeChapterConflictError(deps.toChapterConflictCurrent, {
            code: "chapter.draft_revision_conflict",
            chapter: current,
            expectedRevision: command.draftRevision
          });
        }
        throw chapterWriteInvariant(
          "clearPublishedDraft 返回 null，但同事务重读后 draft_revision 仍与 expected 匹配"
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
        const conflict = classifyPublishConflict(deps.toChapterConflictCurrent, command, current);
        if (conflict !== null) throw conflict;
        throw chapterWriteInvariant("publishGitRef 返回 null，但同事务重读后三把乐观锁仍全部匹配");
      }
      return published;
    },
    versionSource: "author", // source=author（用户 publish）
    // step3 append chapter.published。
    appendEvent: (tx, effect) =>
      tx.eventStore.append({
        tenantId: ctx.tenantId,
        projectId: effect.projectId,
        kind: "chapter.published",
        actorType: "user",
        actorId: ctx.userId,
        entityRef: { kind: "chapter", id: command.chapterId },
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
  return deps.withIdempotentUnitOfWork<ChapterPublishResult, PublishEffect>(
    ctx,
    buildVersionUowOptions<PublishEffect>({
      opts,
      requestHash,
      versionId,
      toSnapshot: deps.toChapterVersionSnapshot,
      externalEffect: plan.externalEffect
    }),
    buildVersionTx2Handler<PublishEffect>(ctx, requestContext, {
      versionId,
      chapterId: command.chapterId,
      commitMessage: command.commitMessage,
      submitForReview: command.submitForReview,
      plan
    })
  );
}
