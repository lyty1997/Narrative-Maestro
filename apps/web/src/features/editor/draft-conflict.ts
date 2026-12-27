/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：从授权冲突中列出可比较的实际正文、各自来源与本次允许的处理方式。
 */

import { DraftResourceSchema, PostgresTextSchema, UuidSchema } from "@narrative-maestro/shared";
import { canOpenDraft, draftOrigin } from "../chapters/draft-basis.ts";
import { LocalBasisSchema, WorkingCopySchema, type LocalBasis } from "./draft-record.ts";
import { checkDraftText } from "./draft-text.ts";
import { sameBasis, sameEditorScope, type EditorSnapshot } from "./startup.ts";
import type { DraftConflict, DraftSource } from "./sync-state.ts";

export interface ConflictCopy {
  readonly source: DraftSource;
  readonly label: string;
  readonly content: string;
  readonly origin: string;
  readonly updatedAt: string | null;
}

export interface ConflictView {
  readonly copies: readonly ConflictCopy[];
  readonly current: string;
  readonly note: string;
  readonly readOnly: string | null;
  readonly canAccept: boolean;
  readonly cloudConflict: boolean;
}

const prefix = "正式版标识 ";
function formalLabel(git: string | null) {
  return git === null ? "尚无正式版" : prefix + git;
}
// 只拆分上面生成的展示文本。所有版本判断和写入仍使用原始快照。
export function versionCaption(value: string, compareTo?: string | null) {
  const parts = value.split(" · ");
  const full = parts.find((part) => part.startsWith(prefix));
  if (!full) return { description: value, number: null };
  const number = full.slice(prefix.length);
  const same = number === compareTo;
  const description = parts
    .flatMap((part) =>
      part !== full ? [part] : compareTo === undefined ? [] : [same ? "与当前正式版相同" : "依据其他正式版"]
    )
    .join(" · ");
  return { description, number: same ? null : number };
}

function chapterLabel(revision: number, git: string | null): string {
  return `章节第 ${String(revision)} 版 · ${formalLabel(git)}`;
}
export function basisLabel(basis: LocalBasis): string {
  return versionCaption(conflictLabel(basis)).description;
}

function conflictLabel(basis: LocalBasis): string {
  return (
    chapterLabel(basis.chapter_revision, basis.base_git_ref) +
    " · 草稿第 " +
    String(basis.draft_revision) +
    " 版"
  );
}

export function draftOriginNote({ baseline, draft }: EditorSnapshot): string | null {
  const origin = draftOrigin({ revision: baseline.chapter_revision, git_ref: baseline.base_git_ref }, draft);
  if (origin === "unknown") return "无法确定已保存的草稿是从哪一版开始写的。";
  if (origin !== "changed") return null;
  return draft.draft_base_git_ref === baseline.base_git_ref && baseline.base_git_ref !== null
    ? "正文未变，章节状态已更新。"
    : "写下这份草稿后，正式版有了变化。";
}

function valid(snapshot: EditorSnapshot): boolean {
  const { scope, baseline, draft, local, published, localIssue, textIssue } = snapshot;
  if (
    !Object.isFrozen(snapshot) ||
    !Object.isFrozen(draft) ||
    !Object.isFrozen(baseline) ||
    !Object.isFrozen(scope)
  )
    return false;
  if (
    !canOpenDraft(
      {
        status: snapshot.status,
        draft_substate: snapshot.draftSubstate,
        git_ref: baseline.base_git_ref
      },
      snapshot.draftEditable
    )
  )
    return false;
  if (
    ![scope.tenantId, scope.userId, scope.authEpoch, scope.projectId, scope.chapterId].every(
      (value) => UuidSchema.safeParse(value).success
    )
  )
    return false;
  if (
    !LocalBasisSchema.safeParse(baseline).success ||
    !DraftResourceSchema.safeParse(draft).success ||
    draft.chapter_id.toLowerCase() !== scope.chapterId ||
    draft.draft_revision !== baseline.draft_revision ||
    (baseline.base_git_ref === null ? published !== null : !PostgresTextSchema.safeParse(published).success)
  )
    return false;
  if (textIssue !== null && (typeof textIssue !== "string" || !textIssue.trim())) return false;
  if (local === null)
    return (
      localIssue === "corrupt" ||
      localIssue === "storage" ||
      localIssue === "security" ||
      localIssue === "quota"
    );
  return (
    Object.is(local.kind, "ready") &&
    Object.isFrozen(local) &&
    sameEditorScope(scope, local.scope) &&
    localIssue === null &&
    (local.working === null ||
      (Object.isFrozen(local.working) && WorkingCopySchema.safeParse(local.working).success))
  );
}

function cloudLabel({ draft }: EditorSnapshot): string {
  const source =
    draft.draft_base_chapter_revision === null
      ? "起始版本不明"
      : chapterLabel(draft.draft_base_chapter_revision, draft.draft_base_git_ref);
  return source + " · 草稿第 " + String(draft.draft_revision) + " 版";
}

function validHistory({ current, previous }: DraftConflict): boolean {
  return (
    Object.isFrozen(previous) &&
    Array.isArray(previous) &&
    previous.every(
      (snapshot: EditorSnapshot) => valid(snapshot) && sameEditorScope(current.scope, snapshot.scope)
    )
  );
}

function classify(conflict: DraftConflict): ConflictView | null {
  const { current, original, work, reason } = conflict;
  if (
    !Object.isFrozen(conflict) ||
    !valid(original) ||
    !valid(current) ||
    !sameEditorScope(current.scope, original.scope) ||
    !validHistory(conflict)
  )
    return null;
  if (!["competition", "unknown", "changed", "local_basis", "missing", "different"].includes(reason))
    return null;
  if (
    work !== null &&
    (!Object.isFrozen(work) ||
      !Object.isFrozen(work.basis) ||
      !PostgresTextSchema.safeParse(work.content).success ||
      !LocalBasisSchema.safeParse(work.basis).success)
  )
    return null;
  const { baseline, draft } = current;
  const working = current.local?.working;
  const recorded = !!working && !!work && working.content === work.content && sameBasis(working, work.basis);
  const copies: ConflictCopy[] = [];
  function add(
    source: DraftSource,
    label: string,
    content: string | null,
    origin: string,
    updatedAt: string | null = null
  ): void {
    if (typeof content === "string")
      copies.push(Object.freeze({ source, label, content, origin, updatedAt }));
  }
  // 时间仅用于展示，不能影响是否持有该稿、是否应当采用或采用哪一份。
  const last = working ? new Date(working.last_local_save_at) : null;
  const localTime = last && Number.isFinite(last.getTime()) ? last.toISOString() : null;
  const official = (s: EditorSnapshot): string =>
    chapterLabel(s.baseline.chapter_revision, s.baseline.base_git_ref);
  add("l3", "正式版", current.published, official(current));
  if (work)
    add(
      "l1",
      recorded ? "本机工作稿" : "本页修改",
      work.content,
      conflictLabel(work.basis),
      recorded ? localTime : null
    );
  add("l2", "已保存的草稿", draft.draft_content_temp, cloudLabel(current), draft.draft_updated_at);
  if (working && !recorded)
    add("stored", "本机已备份的工作稿", working.content, conflictLabel(working), localTime);
  const drafts = new Set([draft.draft_revision]);
  const refs = new Set([baseline.base_git_ref]);
  for (const snapshot of [original, ...conflict.previous]) {
    const { chapter_revision, base_git_ref, draft_revision } = snapshot.baseline;
    const first = snapshot === original;
    if (!drafts.has(draft_revision)) {
      drafts.add(draft_revision);
      add(
        first ? "original_l2" : `older_l2_${draft_revision}`,
        first ? "冲突前的草稿" : `先前的草稿（第 ${String(draft_revision)} 版）`,
        snapshot.draft.draft_content_temp,
        cloudLabel(snapshot),
        snapshot.draft.draft_updated_at
      );
    }
    if (!refs.has(base_git_ref)) {
      refs.add(base_git_ref);
      add(
        first ? "original_l3" : `older_l3_${chapter_revision}`,
        first ? "冲突前的正式版" : `先前的正式版（第 ${String(chapter_revision)} 版）`,
        snapshot.published,
        official(snapshot)
      );
    }
  }
  if (!copies.length) return null;

  const warning = draftOriginNote(current);
  const cloudConflict = warning !== null;
  const note =
    warning ?? (reason === "competition" ? "版本已更新，请重新比较。" : "本机副本和作品中保存的草稿不同。");
  const readOnly =
    current.localIssue === "corrupt"
      ? "本机记录损坏，请先核实原件。"
      : (copies.map((c) => checkDraftText(c.content)).find((value) => value !== null) ?? current.textIssue);
  return Object.freeze({
    copies: Object.freeze(copies),
    current: conflictLabel(baseline),
    note,
    readOnly,
    cloudConflict,
    canAccept: readOnly === null && recorded && (draft.has_unpublished_draft || current.published !== null)
  });
}

/** 只接受同步控制器冻结的结构。异常值不得带着部分正文或默认动作进入弹窗。 */
export function conflictView(conflict: DraftConflict): ConflictView | null {
  try {
    return classify(conflict);
  } catch {
    return null;
  }
}
