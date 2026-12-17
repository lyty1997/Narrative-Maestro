/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：在现有幂等和材料可见性边界内留稿，按原件回读历史与精确文件。
 */

import type { TenantContext, RequestContext, CommandContext, Page, PageQuery } from "../context.ts";
import type {
  TenantDb,
  WithTenantTransaction,
  WithIdempotentUnitOfWork,
  IdempotentOutcome
} from "../db/transaction.ts";
import type { OutlineRecord, RuleRecord } from "../domain/records.ts";
import type { MaterialEntry, MaterialTarget, MaterialCopy } from "../repositories/material-history.ts";
import type { PlanDetail } from "../repositories/material-repository.ts";
import { DomainError, ConflictDomainError } from "../errors.ts";
import {
  type ChapterConflictCurrentMapper,
  chapterRevisionConflict,
  makeChapterConflictError
} from "./chapter-conflict.ts";
import type { ChapterService } from "./chapter-service.ts";
import { computeRequestHash } from "./request-hash.ts";
import { entireText, manuscriptCopy, outlineCopy, planCopy } from "./material-snapshot.ts";

export type KeepMaterialCommand = Readonly<
  MaterialTarget & { name: string | null } & (
      | { kind: "manuscript"; draftRevision: number; chapterRevision: number; gitRef: string | null }
      | { kind: "outline" | "chapter_plan"; revision: number }
    )
>;
export type MaterialDetail = PlanDetail | (MaterialEntry & MaterialCopy);
export interface HistoryDeps {
  readonly withTenantTransaction: WithTenantTransaction;
  readonly withIdempotentUnitOfWork: WithIdempotentUnitOfWork;
  readonly toChapterConflictCurrent: ChapterConflictCurrentMapper;
  readonly toRuleConflictCurrent: (rule: Readonly<RuleRecord>) => unknown;
  readonly toOutlineConflictCurrent: (item: Readonly<OutlineRecord>) => unknown;
  readonly toMaterialSnapshot: (item: MaterialEntry) => unknown;
  readonly chapterService: Pick<ChapterService, "getVersion">;
}
export interface MaterialHistoryMethods {
  keepVersion(
    ctx: TenantContext,
    request: RequestContext,
    command: KeepMaterialCommand,
    opts: CommandContext
  ): Promise<IdempotentOutcome<MaterialEntry>>;
  listHistory(ctx: TenantContext, target: MaterialTarget, page: PageQuery): Promise<Page<MaterialEntry>>;
  readVersion(ctx: TenantContext, target: MaterialTarget, id: string): Promise<MaterialDetail>;
}
function missing({ kind, materialId: id }: MaterialTarget) {
  if (kind === "manuscript") return new DomainError("chapter.not_found", { params: { chapter_id: id } });
  if (kind === "outline") return new DomainError("outline.not_found", { params: { outline_id: id } });
  return new DomainError("rule.not_found", { params: { rule_id: id } });
}
async function visible(tx: TenantDb, target: MaterialTarget) {
  const { projectId, materialId: id, kind } = target;
  if ((await tx.materials.lockCatalog(projectId, "share")) === null)
    throw new DomainError("project.not_found", { params: { project_id: projectId } });
  if (kind === "manuscript") {
    const row = await tx.chapters.lockChapterForDraftWrite(id);
    if (row?.projectId !== projectId) throw missing(target);
    return { kind, row } as const;
  }
  if (kind === "outline") {
    const row = await tx.outlines.lockActiveById(id);
    if (row?.projectId !== projectId) throw missing(target);
    return { kind, row } as const;
  }
  const row = await tx.rules.lockRuleForReviewBasis(id);
  if (row?.projectId !== projectId || !(await tx.volumes.findActiveById(row.volumeId))) throw missing(target);
  return { kind, row } as const;
}
async function exactCopy(
  ctx: TenantContext,
  tx: TenantDb,
  cmd: KeepMaterialCommand,
  deps: HistoryDeps
): Promise<MaterialCopy> {
  const current = await visible(tx, cmd);
  if (current.kind === "manuscript" && cmd.kind === "manuscript") {
    const chapter = current.row;
    if (chapter.draftRevision !== cmd.draftRevision)
      throw makeChapterConflictError(deps.toChapterConflictCurrent, {
        code: "chapter.draft_revision_conflict",
        chapter,
        expectedRevision: cmd.draftRevision
      });
    if (chapter.revision !== cmd.chapterRevision)
      throw await chapterRevisionConflict(
        deps.toChapterConflictCurrent,
        ctx,
        tx,
        chapter,
        cmd.chapterRevision
      );
    if (chapter.gitRef !== cmd.gitRef)
      throw makeChapterConflictError(deps.toChapterConflictCurrent, {
        code: "chapter.git_ref_conflict",
        chapter,
        expectedGitRef: cmd.gitRef,
        actualGitRef: chapter.gitRef
      });
    if (chapter.draftContentTemp === null && chapter.currentVersionId === null)
      throw new DomainError("request.validation_failed", { params: { field: "draft_revision" } });
    return manuscriptCopy(chapter);
  }
  if (current.kind === "outline" && cmd.kind === "outline") {
    const outline = current.row;
    if (outline.revision !== cmd.revision)
      throw new ConflictDomainError("outline.revision_conflict", deps.toOutlineConflictCurrent(outline), {
        params: { outline_id: outline.id, expected_revision: cmd.revision, actual_revision: outline.revision }
      });
    return outlineCopy(outline);
  }
  if (current.kind === "chapter_plan" && cmd.kind === "chapter_plan") {
    const rule = current.row;
    if (rule.revision !== cmd.revision)
      throw new ConflictDomainError("rule.revision_conflict", deps.toRuleConflictCurrent(rule), {
        params: { rule_id: rule.id, expected_revision: cmd.revision, actual_revision: rule.revision }
      });
    return planCopy(rule);
  }
  throw missing(cmd);
}
export function createMaterialHistory(deps: HistoryDeps): MaterialHistoryMethods {
  return {
    async keepVersion(ctx, req, cmd, opts) {
      if (opts.operationType !== "material.version.create")
        throw new DomainError("request.invalid_idempotency_key");
      const outcome = await deps.withIdempotentUnitOfWork<MaterialEntry>(
        ctx,
        {
          ...opts,
          requestHash: computeRequestHash(opts.operationType, cmd),
          successStatus: 201,
          resourceType: "material_version",
          resourceIdOf: (row) => row.id,
          toSnapshot: deps.toMaterialSnapshot
        },
        async (tx) => {
          const copy = await exactCopy(ctx, tx, cmd, deps);
          return tx.materials.retain({
            ...ctx,
            ...copy,
            operation: "manual",
            traceId: req.traceId,
            name: cmd.name
          });
        }
      );
      if (outcome.replayed) await deps.withTenantTransaction(ctx, (tx) => visible(tx, cmd));
      return outcome;
    },
    listHistory(ctx, target, page) {
      return deps.withTenantTransaction(ctx, async (tx) => {
        await visible(tx, target);
        return tx.materials.listHistory(target, page);
      });
    },
    async readVersion(ctx, target, id) {
      const result = await deps.withTenantTransaction<MaterialDetail>(ctx, async (tx) => {
        await visible(tx, target);
        const entry = await tx.materials.findEntry(target, id);
        if (!entry) throw missing(target);
        if (entry.operation === "link") {
          const old = await tx.materials.getPlan(
            { projectId: target.projectId, ruleId: target.materialId },
            id
          );
          if (!old) throw missing(target);
          return old;
        }
        if (!entry.snapshotId) throw missing(target);
        const copy = await tx.materials.readSnapshot(target, entry.snapshotId);
        if (!copy) throw missing(target);
        return { ...entry, ...copy };
      });
      // 正式版文件由不可变版本引用，取正文时不持有数据库行锁。
      if (
        "sourceRanges" in result &&
        result.original.kind === "manuscript" &&
        result.original.content === null &&
        result.original.versionId
      ) {
        const { versionId, gitRef, id: chapterId } = result.original;
        if (!gitRef) throw missing(target);
        const { version, content } = await deps.chapterService.getVersion(ctx, chapterId, gitRef);
        if (version.id !== versionId) throw missing(target);
        return { ...result, original: { ...result.original, content }, sourceRanges: entireText(content) };
      }
      return result;
    }
  };
}
