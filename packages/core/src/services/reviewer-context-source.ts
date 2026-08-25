/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：把冻结的章节 PostgreSQL/Gitea 快照适配为 Reviewer textual 上下文来源。
 */

import type { WithTenantTransaction } from "../db/transaction.ts";
import { DomainError } from "../errors.ts";
import { makeChapterConflictError } from "./chapter-conflict.ts";
import type { ChapterConflictCurrentMapper } from "./chapter-conflict.ts";
import { buildChapterFilePath } from "./chapter-service-support.ts";
import type { ReviewerChapterSource, ReviewerContextSourcePort } from "./context-orchestrator.ts";
import type { GitContentStore } from "./git-content-store.ts";

const RECENT_CHAPTER_LIMIT = 3;

export interface ReviewerContextSourceDeps {
  readonly withTenantTransaction: WithTenantTransaction;
  readonly gitContentStore: GitContentStore;
  readonly toChapterConflictCurrent: ChapterConflictCurrentMapper;
}

/**
 * PG 事务只冻结可见资源与 ref；Gitea 读取在事务提交后执行，避免外部网络占用数据库连接。
 * expected revision/ref 在读取正文前校验，因此快照漂移不会产生 provider 调用或 usage。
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
          const recent = await tx.chapters.findRecentPublishedBefore({
            projectId: chapter.projectId,
            volumeId: chapter.volumeId,
            chapterNumber: chapter.chapterNumber,
            limit: RECENT_CHAPTER_LIMIT
          });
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
