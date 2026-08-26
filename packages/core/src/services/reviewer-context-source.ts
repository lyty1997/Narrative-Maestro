/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：把冻结的章节 PostgreSQL/Gitea 快照适配为 Reviewer textual 上下文来源。
 */

import type { WithTenantTransaction } from "../db/transaction.ts";
import type { ChapterRecord } from "../domain/records.ts";
import { DomainError } from "../errors.ts";
import { makeChapterConflictError } from "./chapter-conflict.ts";
import type { ChapterConflictCurrentMapper } from "./chapter-conflict.ts";
import { buildChapterFilePath } from "./chapter-service-support.ts";
import {
  ContextSourceContractError,
  type ReviewerChapterSource,
  type ReviewerContextSourcePort
} from "./context-orchestrator.ts";
import type { GitContentStore } from "./git-content-store.ts";

export interface ReviewerContextSourceDeps {
  readonly withTenantTransaction: WithTenantTransaction;
  readonly gitContentStore: GitContentStore;
  readonly toChapterConflictCurrent: ChapterConflictCurrentMapper;
}

/**
 * Reviewer service 已把最近章 ID/ref 冻结进 task_started；本端口只在 PG 中复核身份，再按冻结 ref 读 Gitea。
 * Gitea 读取在事务提交后执行，避免外部网络占用数据库连接；当前章 revision/ref 漂移会在 provider 前失败。
 */
export function createReviewerContextSource(
  deps: Readonly<ReviewerContextSourceDeps>
): ReviewerContextSourcePort {
  return {
    async loadReviewerTextualContext(ctx, input, options) {
      options?.executionSignal?.throwIfAborted();
      const snapshot = await deps.withTenantTransaction(
        ctx,
        async (tx) => {
          const chapter = await tx.chapters.findChapterById(input.chapterId);
          if (chapter?.deletedAt !== null || chapter.projectId !== input.projectId) {
            throw new DomainError("chapter.not_found", {
              params: { chapter_id: input.chapterId }
            });
          }
          const project = await tx.projects.findProjectById(input.projectId);
          if (project?.deletedAt !== null) {
            throw new DomainError("chapter.not_found", {
              params: { chapter_id: input.chapterId }
            });
          }
          if (chapter.revision !== input.chapterRevision) {
            throw makeChapterConflictError(deps.toChapterConflictCurrent, {
              code: "chapter.revision_conflict",
              chapter,
              expectedRevision: input.chapterRevision
            });
          }
          if (chapter.status !== "REVIEWING") {
            throw new DomainError("chapter.invalid_transition", {
              params: { from_status: chapter.status, to_status: "USER_REVIEW" }
            });
          }
          if (chapter.gitRef !== input.gitRef) {
            throw new DomainError("review.git_ref_mismatch", {
              params: {
                chapter_id: input.chapterId,
                expected_git_ref: input.gitRef,
                actual_git_ref: chapter.gitRef
              }
            });
          }
          const seenRecentIds = new Set<string>();
          const recent: ChapterRecord[] = [];
          for (const frozen of input.recentChapterRefs) {
            if (seenRecentIds.has(frozen.chapterId)) {
              throw new ContextSourceContractError("Reviewer 冻结的最近章节集合含重复 ID");
            }
            seenRecentIds.add(frozen.chapterId);
            const selected = await tx.chapters.findChapterById(frozen.chapterId);
            if (
              selected === null ||
              selected.id === chapter.id ||
              selected.projectId !== chapter.projectId ||
              selected.volumeId !== chapter.volumeId ||
              selected.chapterNumber < 1 ||
              selected.chapterNumber >= chapter.chapterNumber
            ) {
              throw new ContextSourceContractError("Reviewer 冻结的最近章节身份已损坏");
            }
            recent.push({ ...selected, gitRef: frozen.gitRef });
          }
          return { project, chapter, recent };
        },
        options?.statementTimeoutMs === undefined
          ? undefined
          : { statementTimeoutMs: options.statementTimeoutMs }
      );
      options?.executionSignal?.throwIfAborted();

      const readChapter = async (chapter: {
        readonly id: string;
        readonly projectId: string;
        readonly volumeId: string;
        readonly chapterNumber: number;
        readonly title: string;
        readonly gitRef: string | null;
      }): Promise<ReviewerChapterSource> => {
        const gitRef = chapter.gitRef;
        if (gitRef === null) {
          throw new DomainError("review.git_ref_mismatch", {
            params: { chapter_id: chapter.id, expected_git_ref: input.gitRef, actual_git_ref: null }
          });
        }
        let file;
        try {
          file = await deps.gitContentStore.getFile(
            snapshot.project.gitRepoPath,
            buildChapterFilePath(chapter.chapterNumber),
            gitRef,
            options?.executionSignal === undefined ? undefined : { executionSignal: options.executionSignal }
          );
        } catch (cause) {
          if (options?.executionSignal?.aborted === true) throw cause;
          throw new DomainError("gitea.unavailable", {
            message: "Reviewer 章节正文读取失败",
            idempotencyFinal: false,
            cause
          });
        }
        options?.executionSignal?.throwIfAborted();
        if (file === null) {
          throw new DomainError("gitea.unavailable", {
            message: `Reviewer git_ref 对应正文不存在：${chapter.id}`,
            idempotencyFinal: false
          });
        }
        return {
          chapterId: chapter.id,
          projectId: chapter.projectId,
          volumeId: chapter.volumeId,
          chapterNumber: chapter.chapterNumber,
          title: chapter.title,
          gitRef,
          content: file.content
        };
      };

      const currentChapter = await readChapter(snapshot.chapter);
      const recentChapters: ReviewerChapterSource[] = [];
      for (const recent of snapshot.recent) {
        recentChapters.push(await readChapter(recent));
      }
      return {
        project: snapshot.project,
        chapter: snapshot.chapter,
        currentChapter,
        recentChapters
      };
    }
  };
}
