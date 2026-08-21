/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：把 tenant-scoped PG 与 Gitea 读取适配为 Writer Context Orchestrator 的真实来源端口。
 */

import type { WithTenantTransaction } from "../db/transaction.ts";
import { DomainError } from "../errors.ts";
import type { ContextSourcePort, WriterRecentChapterSource } from "./context-orchestrator.ts";
import { buildChapterFilePath } from "./chapter-service-support.ts";
import type { GitContentStore } from "./git-content-store.ts";

const RECENT_CHAPTER_LIMIT = 3;

export interface WriterContextSourceDeps {
  readonly withTenantTransaction: WithTenantTransaction;
  readonly gitContentStore: GitContentStore;
}

/**
 * 单例 adapter 保持无状态；每次 load 都显式消费本次 TenantContext 建 RLS transaction。
 * PG 事务只负责快照行读取，Gitea HTTP 在事务提交后执行，避免持着数据库连接等待网络。
 */
export function createWriterContextSource(deps: Readonly<WriterContextSourceDeps>): ContextSourcePort {
  return {
    async loadWriterContext(ctx, input, options) {
      options?.executionSignal?.throwIfAborted();
      const snapshot = await deps.withTenantTransaction(
        ctx,
        async (tx) => {
          const project = await tx.projects.findProjectById(input.projectId);
          const chapter = await tx.chapters.findChapterById(input.chapterId);
          const rule = await tx.rules.findRuleById(input.ruleId);
          const volume = chapter === null ? null : await tx.volumes.findActiveById(chapter.volumeId);
          const recent =
            chapter === null
              ? []
              : await tx.chapters.findRecentPublishedBefore({
                  projectId: chapter.projectId,
                  volumeId: chapter.volumeId,
                  chapterNumber: chapter.chapterNumber,
                  limit: RECENT_CHAPTER_LIMIT
                });
          return { project, chapter, rule, volume, recent };
        },
        options?.statementTimeoutMs === undefined
          ? undefined
          : { statementTimeoutMs: options.statementTimeoutMs }
      );
      options?.executionSignal?.throwIfAborted();

      if (snapshot.project === null || snapshot.chapter === null) {
        return {
          project: snapshot.project,
          chapter: snapshot.chapter,
          rule: snapshot.rule,
          volume: snapshot.volume,
          recentChapters: []
        };
      }

      const recentChapters: WriterRecentChapterSource[] = [];
      for (const recent of snapshot.recent) {
        const gitRef = recent.gitRef;
        if (gitRef === null) {
          throw new Error(`findRecentPublishedBefore 返回了 git_ref=null：${recent.id}`);
        }
        let file;
        try {
          file = await deps.gitContentStore.getFile(
            snapshot.project.gitRepoPath,
            buildChapterFilePath(recent.chapterNumber),
            gitRef,
            options?.executionSignal === undefined ? undefined : { executionSignal: options.executionSignal }
          );
        } catch (cause) {
          if (options?.executionSignal?.aborted === true) throw cause;
          throw new DomainError("gitea.unavailable", {
            message: "Writer 最近章节正文读取失败",
            idempotencyFinal: false,
            cause
          });
        }
        options?.executionSignal?.throwIfAborted();
        if (file === null) {
          throw new DomainError("gitea.unavailable", {
            message: `Writer 最近章节 git_ref 对应文件不存在：${recent.id}`,
            idempotencyFinal: false
          });
        }
        recentChapters.push({
          chapterId: recent.id,
          projectId: recent.projectId,
          volumeId: recent.volumeId,
          chapterNumber: recent.chapterNumber,
          title: recent.title,
          gitRef,
          content: file.content
        });
      }

      return {
        project: snapshot.project,
        chapter: snapshot.chapter,
        rule: snapshot.rule,
        volume: snapshot.volume,
        recentChapters
      };
    }
  };
}
