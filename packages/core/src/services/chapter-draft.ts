/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：集中 L2 草稿写入的可见性、行锁、冲突判定和显式丢弃事务。
 */

import type { ChapterId, CommandContext, RequestContext, TenantContext } from "../context.ts";
import type {
  IdempotentOutcome,
  TenantDb,
  WithIdempotentUnitOfWork,
  WithTenantTransaction
} from "../db/transaction.ts";
import type { DiscardDraftCommand, SaveDraftCommand } from "../domain/commands.ts";
import { jsonValuesEqual } from "./json-semantics.ts";
import type { ChapterRecord, SourceRange } from "../domain/records.ts";
import { DomainError } from "../errors.ts";
import type { DraftSaveResult } from "../repositories/chapter-repository.ts";
import { DraftRevisionConflictError } from "../repositories/pg/errors.ts";
import {
  chapterWriteInvariant,
  chapterRevisionConflict,
  draftBaseConflict,
  makeChapterConflictError,
  type ChapterConflictCurrentMapper
} from "./chapter-conflict.ts";
import { requireOwningProject, requireVisibleChapter } from "./chapter-service-support.ts";
import { manuscriptCopy, handWrittenSources } from "./material-snapshot.ts";
import { canWriteLockedDraft } from "./draft-write-guard.ts";
import { computeRequestHash } from "./request-hash.ts";

export interface DraftDiscardResult {
  readonly chapterId: ChapterId;
  readonly draftRevision: number;
  readonly discarded: boolean;
}

interface DraftWriteDeps {
  readonly withTenantTransaction: WithTenantTransaction;
  readonly withIdempotentUnitOfWork: WithIdempotentUnitOfWork;
  readonly toChapterConflictCurrent: ChapterConflictCurrentMapper;
  readonly toDraftDiscardSnapshot: (result: DraftDiscardResult) => unknown;
}

export interface DraftWriteMethods {
  saveDraft(ctx: TenantContext, command: SaveDraftCommand): Promise<DraftSaveResult>;
  discardDraft(
    ctx: TenantContext,
    requestContext: RequestContext,
    command: DiscardDraftCommand,
    opts: CommandContext
  ): Promise<IdempotentOutcome<DraftDiscardResult>>;
}

// 不能拿首次可见性读到的状态做门禁。并发工作流迁移可以改变 status 而不推进 draft_revision。
export async function lockEditableChapter(
  tx: TenantDb,
  ctx: TenantContext,
  chapterId: ChapterId
): Promise<ChapterRecord> {
  const visible = await requireVisibleChapter(tx, chapterId);
  // 等待章节锁期间也要阻止项目软删，确保项目可见与章节可编辑在同一时刻成立。
  await requireOwningProject(tx, visible.projectId, chapterId, "share");
  const locked = await tx.chapters.lockChapterForDraftWrite(chapterId);
  if (locked === null) {
    await requireVisibleChapter(tx, chapterId);
    throw chapterWriteInvariant(`草稿写入锁返回 null，但同事务重读章节仍可见：${chapterId}`);
  }
  if (!(await canWriteLockedDraft(tx, ctx, locked))) {
    throw new DomainError("chapter.edit_not_allowed", {
      params: { chapter_id: chapterId, status: locked.status }
    });
  }
  return locked;
}

type ConflictDeps = Pick<DraftWriteDeps, "toChapterConflictCurrent">;
function draftConflict(deps: ConflictDeps, current: ChapterRecord, expectedRevision: number) {
  if (current.draftRevision === expectedRevision) {
    throw chapterWriteInvariant(`草稿写入更新 0 行但重读 draft_revision 仍等于 expected：${current.id}`);
  }
  return makeChapterConflictError(deps.toChapterConflictCurrent, {
    code: "chapter.draft_revision_conflict",
    chapter: current,
    expectedRevision
  });
}

// 普通保存与采纳共用锁内校验，任何一次采纳均无权采用变化后的基线。
export async function checkDraftBasis(
  deps: ConflictDeps,
  tx: TenantDb,
  ctx: TenantContext,
  current: ChapterRecord,
  command: Pick<
    SaveDraftCommand,
    "expectedRevision" | "expectedDraftRevision" | "expectedBaseGitRef" | "adoptCurrentBase"
  >
): Promise<void> {
  if (current.draftRevision !== command.expectedDraftRevision) {
    throw draftConflict(deps, current, command.expectedDraftRevision);
  }
  if (current.revision !== command.expectedRevision) {
    throw await chapterRevisionConflict(
      deps.toChapterConflictCurrent,
      ctx,
      tx,
      current,
      command.expectedRevision
    );
  }
  if (current.gitRef !== command.expectedBaseGitRef) {
    throw makeChapterConflictError(deps.toChapterConflictCurrent, {
      code: "chapter.git_ref_conflict",
      chapter: current,
      expectedGitRef: command.expectedBaseGitRef,
      actualGitRef: current.gitRef
    });
  }
  if (command.adoptCurrentBase !== true) {
    const conflict = draftBaseConflict(deps.toChapterConflictCurrent, current);
    if (conflict !== null) throw conflict;
  }
}

export async function saveLockedDraft(
  tx: TenantDb,
  ctx: TenantContext,
  current: ChapterRecord,
  command: SaveDraftCommand,
  draftSources: readonly SourceRange[] | null
): Promise<DraftSaveResult> {
  try {
    const before = manuscriptCopy(current);
    const saved = await tx.chapters.saveDraft({ ...command, draftSources });
    const after = manuscriptCopy({
      ...current,
      ...saved,
      draftSources,
      draftContentTemp: command.draftContentTemp,
      draftSessionId: command.draftSessionId
    });
    // 同一章锁内，正式版和材料身份不变。与阶段稿清单一致，只有同步计数和会话变化可忽略。
    if (
      current.draftContentTemp !== command.draftContentTemp ||
      current.draftBaseChapterRevision !== saved.draftBaseChapterRevision ||
      current.draftBaseGitRef !== saved.draftBaseGitRef ||
      !jsonValuesEqual(before.sourceRanges, after.sourceRanges)
    ) {
      await tx.materials.recordEdit(ctx, before, after);
    }
    return saved;
  } catch (err) {
    if (!(err instanceof DraftRevisionConflictError)) throw err;
    // 上述 FOR UPDATE 的锁一直保留到提交。已全部核对却没更新时不能虚构客户端版本冲突。
    throw chapterWriteInvariant(`草稿锁内核验通过后条件写入未命中：${current.id}`);
  }
}

// 撤销沿用普通 PATCH。只在被替换的版本正是本次采纳结果时，按原件逐字核对恢复内容。
async function restoresAdoption(tx: TenantDb, current: ChapterRecord, content: string): Promise<boolean> {
  const { projectId, id, revision, draftRevision } = current;
  const last = await tx.materials.latestAdoption(projectId, id);
  if (last?.resultRevision !== draftRevision || last.chapterRevision !== revision) return false;
  const target = { kind: "manuscript", projectId, materialId: id } as const;
  const entry = await tx.materials.findEntry(target, last.beforeVersionId);
  const copy = entry?.snapshotId ? await tx.materials.readSnapshot(target, entry.snapshotId) : null;
  if (copy?.original.kind !== "manuscript" || copy.original.revision + 1 !== draftRevision)
    throw chapterWriteInvariant(`无法核对采纳前工作稿：${id}`);
  return copy.original.content === content;
}

export function createDraftWriteMethods(deps: DraftWriteDeps): DraftWriteMethods {
  return {
    // 高频 PATCH 无持久幂等键。清理与旧保存竞争时，先报草稿冲突（#205）。
    saveDraft(ctx, command) {
      return deps.withTenantTransaction(ctx, async (tx) => {
        const current = await lockEditableChapter(tx, ctx, command.chapterId);
        await checkDraftBasis(deps, tx, ctx, current, command);
        if (
          current.draftContentTemp !== null &&
          current.draftContentTemp !== command.draftContentTemp &&
          (command.adoptCurrentBase ||
            command.draftContentTemp === "" ||
            (await restoresAdoption(tx, current, command.draftContentTemp)))
        ) {
          await tx.materials.retain({
            ...ctx,
            ...manuscriptCopy(current),
            operation: "before_replace",
            name: null,
            traceId: null
          });
        }
        return saveLockedDraft(
          tx,
          ctx,
          current,
          command,
          handWrittenSources(current, command.draftContentTemp)
        );
      });
    },

    discardDraft(ctx, requestContext, command, opts) {
      if (opts.operationType !== "chapter.draft.discard") {
        throw new DomainError("request.invalid_idempotency_key", {
          message: "丢弃草稿要求 operation_type=chapter.draft.discard"
        });
      }
      return deps.withIdempotentUnitOfWork<DraftDiscardResult>(
        ctx,
        {
          operationType: opts.operationType,
          idempotencyKey: opts.idempotencyKey,
          requestHash: computeRequestHash(opts.operationType, command),
          successStatus: 200,
          resourceType: "chapter",
          resourceIdOf: (result) => result.chapterId,
          toSnapshot: deps.toDraftDiscardSnapshot
        },
        async (tx) => {
          const { chapterId, expectedDraftRevision } = command;
          const before = await lockEditableChapter(tx, ctx, chapterId);
          // 即使已经为空，其他命令产生的新版本也不能冒充本次成功。
          if (command.originalBase) {
            await checkDraftBasis(deps, tx, ctx, before, { expectedDraftRevision, ...command.originalBase });
          } else if (before.draftRevision !== expectedDraftRevision) {
            throw draftConflict(deps, before, expectedDraftRevision);
          }
          if (before.draftContentTemp === null) {
            return { chapterId, draftRevision: before.draftRevision, discarded: false };
          }
          if (before.draftSessionId === null || before.draftUpdatedAt === null) {
            throw chapterWriteInvariant(`待丢弃草稿缺少来源：${chapterId}`);
          }
          await tx.materials.retain({
            ...ctx,
            ...manuscriptCopy(before),
            operation: "before_discard",
            name: null,
            traceId: requestContext.traceId
          });
          const after = await tx.chapters.discardDraftIfCurrent(command);
          if (after === null) {
            throw draftConflict(deps, await requireVisibleChapter(tx, chapterId), expectedDraftRevision);
          }
          if (
            after.draftRevision !== before.draftRevision + 1 ||
            after.draftContentTemp !== null ||
            after.draftSessionId !== null ||
            after.draftUpdatedAt !== null ||
            after.draftBaseChapterRevision !== null ||
            after.draftBaseGitRef !== null
          ) {
            throw chapterWriteInvariant(`丢弃草稿后版本或空状态异常：${chapterId}`);
          }
          await tx.materials.recordEdit(ctx, manuscriptCopy(before), manuscriptCopy(after));
          await tx.eventStore.append({
            tenantId: ctx.tenantId,
            projectId: before.projectId,
            kind: "chapter.draft_discarded",
            actorType: "user",
            actorId: ctx.userId,
            entityRef: { kind: "chapter", id: chapterId },
            payload: {
              chapter_id: chapterId,
              before_draft_revision: before.draftRevision,
              after_draft_revision: after.draftRevision,
              draft_session_id: before.draftSessionId
            },
            traceId: requestContext.traceId
          });
          return { chapterId, draftRevision: after.draftRevision, discarded: true };
        }
      );
    }
  };
}
