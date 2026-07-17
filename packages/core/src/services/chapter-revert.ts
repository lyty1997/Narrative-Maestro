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

import type { CommandContext, RequestContext, TenantContext } from "../context.ts";
import type { IdempotentOutcome } from "../db/transaction.ts";
import type { RevertChapterCommand } from "../domain/commands.ts";
import { DomainError } from "../errors.ts";
import { chapterWriteInvariant, makeChapterConflictError } from "./chapter-conflict.ts";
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
  type RevertEffect,
  type VersionWritePlan
} from "./chapter-version-write.ts";
import { sha256Hex } from "./content-hash.ts";
import type { GetFileResult } from "./git-content-store.ts";
import { computeRequestHash } from "./request-hash.ts";

export function revertChapter(
  deps: Readonly<ChapterWriteDeps>,
  ctx: TenantContext,
  requestContext: RequestContext,
  command: Readonly<RevertChapterCommand>,
  opts: CommandContext
): Promise<IdempotentOutcome<ChapterPublishResult>> {
  // 版本行主键事务外预生成（同 publish）；成功 resource_id 由实际结果提取，短路记录既有 version.id。
  const versionId = createUuidV7();
  const requestHash = computeRequestHash(opts.operationType, command);
  const plan: VersionWritePlan<RevertEffect> = {
    // ── 外部副作用钩子（§6.1）：读 + 预校验主行 revision + 取目标正文 + commitFile ──
    externalEffect: async (effectCtx) => {
      // ① 读 + 预校验（只读短事务）：仅校主行 revision（revert 错误面只含 revision_conflict，不碰草稿锁）。
      const read = await deps.withTenantTransaction(effectCtx, async (tx) => {
        const chapter = await requireVisibleChapter(tx, command.chapterId);
        if (chapter.revision !== command.chapterRevision) {
          // commit 前拒（无 Gitea 孤儿）；revert 唯一冲突类型。
          throw makeChapterConflictError(deps.toChapterConflictCurrent, {
            code: "chapter.revision_conflict",
            chapter,
            expectedRevision: command.chapterRevision
          });
        }
        // submit_for_review 状态前置也在 commit 前校验（同 publish §3.5-①）：非法迁移在此拒，避免 commit 后才发现产生孤儿。
        if (command.submitForReview && !chapterTransitionAllowed(chapter.status, "REVIEWING")) {
          throw new DomainError("chapter.invalid_transition", {
            params: { from_status: chapter.status, to_status: "REVIEWING" }
          });
        }
        const project = await requireOwningProject(tx, chapter.projectId, command.chapterId);
        return {
          projectId: chapter.projectId,
          gitRepoPath: project.gitRepoPath,
          chapterNumber: chapter.chapterNumber,
          fromGitRef: chapter.gitRef // revert 前的发布线 SHA（事件 from_git_ref 留痕；无发布版本时 null）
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
      // ③ content_hash(目标正文)；④ commitFile + change_size（把目标正文作为新前向 commit 重提；== 当前 HEAD → reused）。
      const contentHash = sha256Hex(target.content);
      const measure = await commitAndMeasureChange(deps.gitContentStore, {
        gitRepoPath: read.gitRepoPath,
        filePath,
        content: target.content,
        contentHash,
        message: command.commitMessage,
        author: buildCommitAuthor(effectCtx),
        failureMessage: "Gitea 提交 / 读取失败（revert）"
      });
      return {
        sha: measure.sha,
        reused: measure.reused,
        contentHash,
        changeSize: measure.changeSize,
        projectId: read.projectId,
        fromGitRef: read.fromGitRef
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
        throw makeChapterConflictError(deps.toChapterConflictCurrent, {
          code: "chapter.revision_conflict",
          chapter: current,
          expectedRevision: command.chapterRevision
        });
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
          throw makeChapterConflictError(deps.toChapterConflictCurrent, {
            code: "chapter.revision_conflict",
            chapter: current,
            expectedRevision: command.chapterRevision
          });
        }
        throw chapterWriteInvariant("revertGitRef 返回 null，但同事务重读后 revision 仍与 expected 匹配");
      }
      return reverted;
    },
    versionSource: "revert", // source=revert（回退新 commit）
    // step3 append chapter.reverted（同构 + revert 专属 target_sha/from_git_ref，§6.2）。
    appendEvent: (tx, effect) =>
      tx.eventStore.append({
        tenantId: ctx.tenantId,
        projectId: effect.projectId,
        kind: "chapter.reverted",
        actorType: "user",
        actorId: ctx.userId,
        entityRef: { kind: "chapter", id: command.chapterId },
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
  return deps.withIdempotentUnitOfWork<ChapterPublishResult, RevertEffect>(
    ctx,
    buildVersionUowOptions<RevertEffect>({
      opts,
      requestHash,
      toSnapshot: deps.toChapterVersionSnapshot,
      externalEffect: plan.externalEffect
    }),
    buildVersionTx2Handler<RevertEffect>(ctx, requestContext, {
      versionId,
      chapterId: command.chapterId,
      commitMessage: command.commitMessage,
      submitForReview: command.submitForReview,
      plan
    })
  );
}
