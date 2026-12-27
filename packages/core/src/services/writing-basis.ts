/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：同一处核对章、草稿依据与已授权范围，事务外只取冻结的正式版本。
 */

import type { TenantContext } from "../context.ts";
import type { TenantDb } from "../db/transaction.ts";
import type { ChapterWorkspaceInput, WritingAction, WritingBasis } from "../domain/director-writing.ts";
import type { ChapterService } from "./chapter-service.ts";
import { DomainError } from "../errors.ts";
import {
  chapterRevisionConflict,
  draftBaseConflict,
  makeChapterConflictError,
  type ChapterConflictCurrentMapper
} from "./chapter-conflict.ts";
import { canWriteLockedDraft } from "./draft-write-guard.ts";
import { jsonValuesEqual } from "./json-semantics.ts";

export interface WritingSources {
  readonly chapterService: Pick<ChapterService, "getVersion">;
  readonly toChapterConflictCurrent: ChapterConflictCurrentMapper;
}

// 自由对话的权限上限只来自本轮独立祈使句。引述、假设、提问和其他目标留在讨论，
// 结构回复也不能把讨论升级为委托。按钮本身已经表达了作者选择的动作。
export function authorizedAction(
  w: ChapterWorkspaceInput,
  question: string,
  first: boolean
): WritingAction | null {
  if (w.action === "discuss") return null;
  if (w.action !== "auto") return w.action;
  const request = question
    .trim()
    .replace(/[。！!]+$/u, "")
    .trim()
    .replace(/^(?:请你|请|麻烦你|麻烦)?(?:帮我|替我|给我|为我)?(?:直接|现在)?/u, "");
  if (
    /^(?:起草|写|写出|写好|写一版|代写)(?:本章|这一章|这章|当前章)(?:的)?(?:正文|初稿|第一稿)?(?:吧)?$/u.test(
      request
    ) ||
    (first && /^(?:起草|写|写出|写好|代写)第[一1]章(?:正文|初稿|第一稿)?(?:吧)?$/u.test(request))
  )
    return "draft";
  if (
    /^(?:(?:照着|接着|按)(?:我的稿子|这篇稿子|本章|我的手稿|这段|原文))?(?:续写|接着写|接下去|继续写|往下写|接着往下写)(?:本章|这章|下去|一段)?(?:吧)?$/u.test(
      request
    )
  )
    return "continue";
  if (/^(?:重写|改写)(?:本章|这章|这一章|当前章)(?:吧)?$/u.test(request) && w.scope !== "selection")
    return "rewrite";
  if (
    /^(?:重写|改写)(?:选段|选中部分|选中的文字|这段|这一段)(?:吧)?$/u.test(request) &&
    w.scope === "selection"
  )
    return "rewrite";
  return null;
}

export async function requireWritingTarget(
  tx: TenantDb,
  projectId: string,
  chapterId: string,
  mode: "share" | "update" | "snapshot"
) {
  if (mode !== "snapshot" && (await tx.materials.lockCatalog(projectId, mode)) === null)
    throw new DomainError("project.not_found", { params: { project_id: projectId } });
  const chapter = await tx.chapters.findChapterById(chapterId);
  if (
    chapter?.projectId !== projectId ||
    chapter.deletedAt !== null ||
    !(await tx.volumes.findActiveById(chapter.volumeId))
  )
    throw new DomainError("chapter.not_found", { params: { chapter_id: chapterId } });
}

// 事务内只固定引用，锁定顺序跟随作品、原章、关联、任务，模型和文件 I/O 均在事务外。
export async function resolveWritingBasis(
  tx: TenantDb,
  ctx: TenantContext,
  projectId: string,
  requested: ChapterWorkspaceInput,
  question: string,
  sources: WritingSources,
  check: "dispatch" | "delivery" | "snapshot" = "dispatch"
) {
  // 只有已经按原作者和主会话定位到写作请求的只读快照可以省略行锁。
  const snapshot = check === "snapshot";
  await requireWritingTarget(tx, projectId, requested.chapterId, snapshot ? "snapshot" : "update");
  const project = await tx.projects.findProjectById(projectId);
  if (project?.deletedAt !== null) throw new DomainError("project.not_found");
  if (project.status !== "INSPIRATION" && project.status !== "OUTLINE")
    throw new DomainError("project.invalid_transition", {
      params: { from_status: project.status, to_status: "OUTLINE" }
    });
  const chapter = snapshot
    ? await tx.chapters.findChapterById(requested.chapterId)
    : await tx.chapters.lockChapterForDraftWrite(requested.chapterId);
  if (chapter?.projectId !== projectId)
    throw new DomainError("chapter.not_found", { params: { chapter_id: requested.chapterId } });
  const w = check !== "dispatch" ? { ...requested, draftRevision: chapter.draftRevision } : requested;
  const map = sources.toChapterConflictCurrent;
  if (chapter.draftRevision !== w.draftRevision)
    throw makeChapterConflictError(map, {
      code: "chapter.draft_revision_conflict",
      chapter,
      expectedRevision: w.draftRevision
    });
  if (chapter.revision !== w.chapterRevision) {
    // 仅委托命令需要带当前审核进度的冲突快照。判断旧结果的用途时不生成 409，也不索取审核写锁。
    if (check !== "dispatch") throw new DomainError("director.turn_superseded");
    throw await chapterRevisionConflict(map, ctx, tx, chapter, w.chapterRevision);
  }
  if (chapter.gitRef !== w.baseGitRef)
    throw makeChapterConflictError(map, {
      code: "chapter.git_ref_conflict",
      chapter,
      expectedGitRef: w.baseGitRef,
      actualGitRef: chapter.gitRef
    });
  const conflict = draftBaseConflict(map, chapter);
  if (conflict) throw conflict;
  if (chapter.gitRef !== null && chapter.currentVersionId === null)
    throw makeChapterConflictError(map, { code: "chapter.draft_base_conflict", chapter, reason: "unknown" });
  if (!(await canWriteLockedDraft(tx, ctx, chapter)))
    throw new DomainError("chapter.edit_not_allowed", {
      params: { chapter_id: w.chapterId, status: chapter.status }
    });
  const book = w.scope === "book",
    selected = w.scope === "selection";
  const link = selected ? null : await tx.writings.linkedPlan(projectId, w.chapterId);
  const rule = !link
    ? null
    : snapshot
      ? await tx.rules.findRuleById(link.id)
      : await tx.rules.lockRuleForReviewBasis(link.id);
  if (link && (rule?.projectId !== projectId || rule.deletedAt !== null))
    throw new DomainError("rule.not_found", { params: { rule_id: link.id } });
  const outlines = book ? await tx.outlines.listActiveByProject(projectId) : [];
  const current = book ? await tx.chapterVersions.readCurrentApproval(chapter.id) : null;
  if (book && !current) throw new DomainError("chapter.not_found", { params: { chapter_id: chapter.id } });
  const { first, previous } = book
    ? await tx.writings.preceding(projectId, chapter.id, snapshot ? "snapshot" : "share")
    : { first: false, previous: [] };
  const report =
    book && chapter.gitRef
      ? await tx.reviewReports.findLatestByChapter(projectId, chapter.id, chapter.gitRef)
      : null;
  const basis: WritingBasis = {
    v: 1,
    workspace: w,
    stage: project.status,
    action: authorizedAction(w, question, first),
    versionId: chapter.currentVersionId,
    hasDraft: chapter.draftContentTemp !== null,
    storyOrderRevision: current?.storyOrderRevision ?? null,
    plan: rule && link ? { ...link, revision: rule.revision } : null,
    outlines: outlines.map(({ id, revision }) => ({ id, revision })),
    previous,
    reportId: report?.id ?? null
  };
  return {
    basis,
    draft: chapter.draftContentTemp,
    materials: selected
      ? {}
      : {
          title: chapter.title,
          ...(rule
            ? {
                plan: {
                  plot: rule.detailedOutline,
                  narration: rule.writingConstraints,
                  ending: rule.hookDesign
                }
              }
            : {}),
          ...(book
            ? {
                outlines: outlines.map(({ title, body }) => ({ title, body })),
                report: report?.issues.map((i) => i.summary) ?? []
              }
            : {})
        }
  };
}

export type WritingContext = Awaited<ReturnType<typeof resolveWritingBasis>>;
export async function loadWritingMaterials(
  ctx: TenantContext,
  sources: WritingSources,
  current: WritingContext,
  signal: AbortSignal
) {
  const { basis, draft } = current;
  const w = basis.workspace;
  const failed = new AbortController();
  const executionSignal = AbortSignal.any([signal, failed.signal]);
  executionSignal.throwIfAborted();
  async function version(id: string, sha: string, versionId: string | null) {
    const result = await sources.chapterService.getVersion(ctx, id, sha, { executionSignal });
    executionSignal.throwIfAborted();
    if (
      result.version.id !== versionId ||
      result.version.gitRef !== sha ||
      result.version.chapterId.toLowerCase() !== id.toLowerCase() ||
      result.version.tenantId !== ctx.tenantId
    )
      throw new DomainError("gitea.version_not_found", { params: { chapter_id: id, sha } });
    return result.content;
  }
  const text =
    draft ?? (w.baseGitRef === null ? "" : await version(w.chapterId, w.baseGitRef, basis.versionId));
  if (w.scope === "selection") {
    const chars = Array.from(text),
      r = w.selection;
    if (
      !r ||
      !Number.isSafeInteger(r.start) ||
      !Number.isSafeInteger(r.end) ||
      r.start < 0 ||
      r.end <= r.start ||
      r.end > chars.length
    )
      throw new DomainError("request.validation_failed", { params: { field: "workspace.selection" } });
    return { selection: chars.slice(r.start, r.end).join("") };
  }
  if (w.scope !== "book") return { ...current.materials, text };
  executionSignal.throwIfAborted();
  const reads = basis.previous.map((c) => version(c.id, c.gitRef, c.versionId));
  try {
    const approvedPrevious = await Promise.all(reads);
    executionSignal.throwIfAborted();
    return { ...current.materials, text, approvedPrevious };
  } catch (error) {
    // 首个失败立即取消其余读取，但所有请求退出前不能让调用方释放租约。
    failed.abort(error);
    await Promise.allSettled(reads);
    throw error;
  }
}

export async function recheckWritingBasis(
  tx: TenantDb,
  ctx: TenantContext,
  projectId: string,
  question: string,
  expected: WritingBasis,
  sources: WritingSources
) {
  try {
    const current = await resolveWritingBasis(tx, ctx, projectId, expected.workspace, question, sources);
    return jsonValuesEqual(current.basis, expected) ? current : null;
  } catch (error) {
    if (error instanceof DomainError && error.httpStatus >= 400 && error.httpStatus < 500) return null;
    throw error;
  }
}

/** 交回和读取复用同一判断。改稿不掩盖换版、变更安排、失权或章节状态变化。 */
export async function writingUse(
  tx: TenantDb,
  ctx: TenantContext,
  projectId: string,
  question: string,
  expected: WritingBasis,
  sources: WritingSources,
  mode: "delivery" | "snapshot" = "delivery"
): Promise<"apply" | "compare" | "none"> {
  try {
    const { basis } = await resolveWritingBasis(
      tx,
      ctx,
      projectId,
      expected.workspace,
      question,
      sources,
      mode
    );
    if (jsonValuesEqual(basis, expected)) return "apply";
    if (basis.workspace.draftRevision <= expected.workspace.draftRevision) return "none";
    const withoutDraftChange = {
      ...basis,
      workspace: { ...basis.workspace, draftRevision: expected.workspace.draftRevision },
      hasDraft: expected.hasDraft
    };
    return jsonValuesEqual(withoutDraftChange, expected) ? "compare" : "none";
  } catch (error) {
    if (error instanceof DomainError && error.httpStatus >= 400 && error.httpStatus < 500) return "none";
    throw error;
  }
}
