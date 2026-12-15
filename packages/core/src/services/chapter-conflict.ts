/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：实现章节并发冲突快照流程及其业务不变量。
 */

/**
 * 章节乐观锁冲突的构造单源。
 *
 * core 只持有 ChapterRecord，不依赖 apps/api 的 wire DTO；具体 `current` 形状由 API 边界注入的纯 mapper
 * 生成。mapper 抛错代表确定性的契约/序列化缺陷，必须作为 final 500 暴露，不能把一个缺失 current 的
 * 畸形 409 写进幂等记录。
 */
import type { AutoReviewSummary, ConflictErrorCode } from "@narrative-maestro/shared";
import type { TenantContext } from "../context.ts";
import type { TenantDb } from "../db/transaction.ts";
import { readAutoReviewSummary } from "./auto-review-projection.ts";

import type { ChapterRecord } from "../domain/records.ts";
import { ConflictDomainError, DomainError } from "../errors.ts";

export type ChapterConflictErrorCode = Extract<
  ConflictErrorCode,
  | "chapter.revision_conflict"
  | "chapter.draft_revision_conflict"
  | "chapter.draft_base_conflict"
  | "chapter.git_ref_conflict"
>;

export type ChapterConflictCurrentMapper = (
  code: ChapterConflictErrorCode,
  chapter: Readonly<ChapterRecord>,
  autoReview?: AutoReviewSummary
) => unknown;

type ChapterConflictInput =
  | {
      readonly code: "chapter.revision_conflict";
      readonly chapter: Readonly<ChapterRecord>;
      readonly expectedRevision: number;
    }
  | {
      readonly code: "chapter.draft_revision_conflict";
      readonly chapter: Readonly<ChapterRecord>;
      readonly expectedRevision: number;
    }
  | {
      readonly code: "chapter.draft_base_conflict";
      readonly chapter: Readonly<ChapterRecord>;
      readonly reason: "unknown" | "changed";
    }
  | {
      readonly code: "chapter.git_ref_conflict";
      readonly chapter: Readonly<ChapterRecord>;
      readonly expectedGitRef: string | null;
      /** 实际参与比较的 ref 可能来自 Gitea，而不一定等于 PG Chapter 快照中的 gitRef。 */
      readonly actualGitRef: string | null;
    };

/**
 * 生成必带 current 的章节冲突。discriminated union 让每个冲突码只能携带对应的 expected/actual 参数，
 * 避免调用点漏字段或把 draft revision 填进主 revision。
 */
export function makeChapterConflictError(
  toCurrent: ChapterConflictCurrentMapper,
  input: ChapterConflictInput,
  autoReview?: AutoReviewSummary
): ConflictDomainError<ChapterConflictErrorCode> {
  let current: unknown;
  try {
    current = toCurrent(input.code, input.chapter, autoReview);
  } catch (cause) {
    throw new DomainError("system.unknown", {
      message: `章节冲突 current 映射失败：${input.code}`,
      cause
    });
  }

  switch (input.code) {
    case "chapter.revision_conflict":
      return new ConflictDomainError(input.code, current, {
        params: {
          chapter_id: input.chapter.id,
          expected_revision: input.expectedRevision,
          actual_revision: input.chapter.revision
        }
      });
    case "chapter.draft_revision_conflict":
      return new ConflictDomainError(input.code, current, {
        params: {
          chapter_id: input.chapter.id,
          expected_revision: input.expectedRevision,
          actual_revision: input.chapter.draftRevision
        }
      });
    case "chapter.draft_base_conflict":
      return new ConflictDomainError(input.code, current, {
        params: { chapter_id: input.chapter.id, reason: input.reason }
      });
    case "chapter.git_ref_conflict":
      return new ConflictDomainError(input.code, current, {
        params: {
          chapter_id: input.chapter.id,
          expected_git_ref: input.expectedGitRef,
          actual_git_ref: input.actualGitRef
        }
      });
  }
}

/** 保存与两次发布检查都要核对这份 L2 最初的依据。即使 SHA 没变，审核仍可能推进主版本。 */
export function draftBaseConflict(
  toCurrent: ChapterConflictCurrentMapper,
  chapter: Readonly<ChapterRecord>
): ConflictDomainError<ChapterConflictErrorCode> | null {
  if (chapter.draftContentTemp === null) return null;
  if (chapter.draftBaseChapterRevision === chapter.revision && chapter.draftBaseGitRef === chapter.gitRef)
    return null;
  return makeChapterConflictError(toCurrent, {
    code: "chapter.draft_base_conflict",
    chapter,
    reason: chapter.draftBaseChapterRevision === null ? "unknown" : "changed"
  });
}

/** 在同一事务内冻结 revision 冲突所需的在审进度，避免详情和 409 的 DTO 漂移。 */
export async function chapterRevisionConflict(
  toCurrent: ChapterConflictCurrentMapper,
  ctx: TenantContext,
  tx: TenantDb,
  chapter: Readonly<ChapterRecord>,
  expectedRevision: number
): Promise<ConflictDomainError<ChapterConflictErrorCode>> {
  const current =
    chapter.status === "REVIEWING" ? await tx.chapters.lockChapterForReviewDecision(chapter.id) : chapter;
  if (current === null) throw new DomainError("chapter.not_found");
  return makeChapterConflictError(
    toCurrent,
    { code: "chapter.revision_conflict", chapter: current, expectedRevision },
    await readAutoReviewSummary(ctx, tx, current)
  );
}

/** 条件 UPDATE 返回 null，但同事务重读后锁值仍全部匹配：这不是客户端冲突，而是实现不变量损坏。 */
export function chapterWriteInvariant(message: string): DomainError {
  return new DomainError("system.unknown", { message });
}
