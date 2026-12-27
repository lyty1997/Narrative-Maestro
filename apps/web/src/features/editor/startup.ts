/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：按当前账号、独占资格和三个版本裁决作者工作稿，保留冲突各方及其原始依据。
 */

import type { ChapterResource, DraftResource } from "@narrative-maestro/shared";
import type { ChapterPartition } from "../chapters/chapter-lock.ts";
import { draftOrigin, canOpenDraft, sameDraftVersion, legacyVersionStatus } from "../chapters/draft-basis.ts";
import type { LocalBasis, LocalCopies } from "./draft-record.ts";
import { checkDraftText } from "./draft-text.ts";
import type { LocalRead } from "./local-drafts.ts";

/** 两个章节读取和独立的草稿读取由同一登录发起，均已按共享 DTO 校验。 */
export interface EditorRead {
  readonly scope: ChapterPartition;
  readonly metadata: Readonly<ChapterResource>;
  readonly chapter: Readonly<ChapterResource>;
  readonly draft: Readonly<DraftResource>;
  readonly draftEditable?: boolean;
}

export interface StartupInput extends EditorRead {
  readonly identity: ChapterPartition | null;
  readonly authorised: boolean;
  readonly exclusive: boolean;
  readonly local: LocalRead;
}

export interface EditorSnapshot {
  readonly scope: ChapterPartition;
  readonly status: ChapterResource["status"];
  readonly draftSubstate: ChapterResource["draft_substate"];
  readonly draftEditable?: boolean;
  readonly baseline: LocalBasis;
  readonly published: string | null;
  readonly draft: Readonly<DraftResource>;
  // 保留由本地存储签发的不可变对象，后续比对和清理仍要核验原件。
  readonly local: LocalCopies | null;
  readonly localIssue: "corrupt" | "quota" | "storage" | "security" | null;
  readonly textIssue: string | null;
}

export function offersVersionSave(snapshot: EditorSnapshot): boolean {
  return snapshot.published !== null && legacyVersionStatus(snapshot.status);
}

interface Selection {
  readonly content: string;
  readonly snapshot: EditorSnapshot;
}

export type WritableStartup = Selection &
  (
    | { readonly kind: "blank"; readonly source: "blank" }
    | { readonly kind: "restore_local"; readonly source: "l1" }
    | { readonly kind: "load_l2"; readonly source: "l2" }
    | { readonly kind: "load_l3"; readonly source: "l3" }
  );

export type EditorStartup =
  | WritableStartup
  | { readonly kind: "read_only"; readonly reason: "denied" | "lock" | "status" | "unpublished" }
  | (Selection & {
      readonly kind: "read_only";
      readonly reason: "text";
      readonly source: WritableStartup["source"];
    })
  | { readonly kind: "needs_confirmation" }
  | { readonly kind: "reread" }
  | { readonly kind: "corrupt_local" }
  | {
      readonly kind: "conflict";
      readonly reason: "unknown" | "changed" | "local_basis" | "missing" | "different";
      readonly snapshot: EditorSnapshot;
    };

function sameOwner(left: ChapterPartition, right: ChapterPartition): boolean {
  return (
    left.tenantId === right.tenantId &&
    left.userId === right.userId &&
    left.projectId === right.projectId &&
    left.chapterId === right.chapterId
  );
}

export function sameEditorScope(left: ChapterPartition, right: ChapterPartition): boolean {
  return sameOwner(left, right) && left.authEpoch === right.authEpoch;
}

export function sameBasis(left: LocalBasis, right: LocalBasis): boolean {
  return (
    left.chapter_revision === right.chapter_revision &&
    left.base_git_ref === right.base_git_ref &&
    left.draft_revision === right.draft_revision
  );
}

/** 空 Git 引用没有可读的正式版，不能用空串代替。草稿版本可以独立于主版本变化。 */
export function consistentEditorRead({ scope, metadata, chapter, draft }: EditorRead): boolean {
  return (
    chapter.project_id.toLowerCase() === scope.projectId &&
    chapter.id.toLowerCase() === scope.chapterId &&
    metadata.project_id.toLowerCase() === scope.projectId &&
    metadata.status === chapter.status &&
    metadata.draft_substate === chapter.draft_substate &&
    metadata.revision === chapter.revision &&
    metadata.git_ref === chapter.git_ref &&
    (chapter.git_ref === null) === (chapter.content_markdown === undefined) &&
    sameDraftVersion(metadata, draft) &&
    sameDraftVersion(chapter, draft)
  );
}

/** 只使用草稿身份、依据与原文。展示时间不能决定是否是作者刚看到的那一份。 */
export function sameEditorDraft(expected: Readonly<DraftResource>, draft: Readonly<DraftResource>): boolean {
  return (
    expected.chapter_id.toLowerCase() === draft.chapter_id.toLowerCase() &&
    expected.draft_revision === draft.draft_revision &&
    expected.has_unpublished_draft === draft.has_unpublished_draft &&
    expected.draft_content_temp === draft.draft_content_temp &&
    expected.draft_base_chapter_revision === draft.draft_base_chapter_revision &&
    expected.draft_base_git_ref === draft.draft_base_git_ref &&
    expected.draft_session_id === draft.draft_session_id
  );
}

export function matchesEditorRead(expected: EditorSnapshot, read: EditorRead): boolean {
  const { scope, chapter, draft } = read;
  return (
    sameEditorScope(expected.scope, scope) &&
    consistentEditorRead(read) &&
    canOpenDraft(chapter, read.draftEditable) &&
    expected.status === chapter.status &&
    expected.draftSubstate === chapter.draft_substate &&
    expected.baseline.chapter_revision === chapter.revision &&
    expected.baseline.base_git_ref === chapter.git_ref &&
    expected.baseline.draft_revision === draft.draft_revision &&
    expected.published === (chapter.content_markdown ?? null) &&
    sameEditorDraft(expected.draft, draft)
  );
}

function select(choice: WritableStartup): EditorStartup {
  const { snapshot } = choice;
  if (snapshot.textIssue !== null)
    return { kind: "read_only", reason: "text", content: choice.content, source: choice.source, snapshot };
  return choice;
}

/** 这里只消费已经过权限复核的事实。本人跨登录确认由存储层对原记录发放新凭据，不接受额外放行开关。 */
export function resolveEditorStartup(input: StartupInput): EditorStartup {
  const { identity, scope, chapter, draft, local } = input;
  const denied = { kind: "read_only", reason: "denied" } as const;
  if (!identity || !input.authorised || !sameEditorScope(identity, scope)) return denied;
  if (!input.exclusive) return { kind: "read_only", reason: "lock" };
  // 只允许当前仍可编辑且章节读取一致的页面请求本人查看旧稿。
  if (!consistentEditorRead(input)) return { kind: "reread" };
  if (!canOpenDraft(chapter, input.draftEditable)) return { kind: "read_only", reason: "status" };
  if (local.kind === "ready") {
    if (!sameOwner(identity, local.scope)) return denied;
    if (identity.authEpoch !== local.scope.authEpoch) return { kind: "needs_confirmation" };
  }
  if (local.kind === "needs_confirmation") return { kind: "needs_confirmation" };
  let localIssue: EditorSnapshot["localIssue"] = null;
  if (local.kind === "failure") {
    switch (local.reason) {
      case "denied":
      case "foreign":
        return denied;
      case "lock":
        return { kind: "read_only", reason: "lock" };
      case "changed":
        return { kind: "reread" };
      case "storage":
      case "security":
      case "quota":
        localIssue = local.reason;
        break;
      case "invalid":
      case "serialization":
      case "corrupt":
        localIssue = "corrupt";
    }
  }

  const copies = local.kind === "ready" ? local : null;
  const working = copies?.working;
  const published = chapter.content_markdown ?? null;
  const cloud = draft.draft_content_temp;
  const baseline = Object.freeze({
    chapter_revision: chapter.revision,
    base_git_ref: chapter.git_ref,
    draft_revision: draft.draft_revision
  });
  // 不让较短的副本绕过原文上限。独立发布备份不参与编辑、冲突或长度裁决。
  const texts = new Set([published, cloud, working?.content]);
  let textIssue: string | null = null;
  for (const text of texts) {
    if (typeof text !== "string") continue;
    textIssue = checkDraftText(text);
    if (textIssue !== null) break;
  }
  const snapshot: EditorSnapshot = Object.freeze({
    scope: Object.freeze({ ...scope }),
    status: chapter.status,
    draftSubstate: chapter.draft_substate,
    ...(input.draftEditable !== undefined && { draftEditable: input.draftEditable }),
    baseline,
    published,
    draft: Object.freeze({ ...draft }),
    local: copies,
    localIssue,
    textIssue
  });

  const origin = draftOrigin(chapter, draft);
  if (origin === "unknown" || origin === "changed") return { kind: "conflict", reason: origin, snapshot };
  if (localIssue === "corrupt") return { kind: "corrupt_local" };
  if (working) {
    if (!sameBasis(working, baseline)) return { kind: "conflict", reason: "local_basis", snapshot };
    if (working.sync_status !== "synced_to_l2")
      return select({ kind: "restore_local", source: "l1", content: working.content, snapshot });
    if (cloud === null) return { kind: "conflict", reason: "missing", snapshot };
    if (working.content !== cloud) return { kind: "conflict", reason: "different", snapshot };
  }
  if (cloud !== null) return select({ kind: "load_l2", source: "l2", content: cloud, snapshot });
  if (published !== null) return select({ kind: "load_l3", source: "l3", content: published, snapshot });
  // 两层都确证无稿才打开空白，缺少本机读取凭据不能当作空。
  if (copies && (chapter.status === "BACKLOG" || chapter.status === "DRAFTING"))
    return select({ kind: "blank", source: "blank", content: "", snapshot });
  return { kind: "read_only", reason: "unpublished" };
}
