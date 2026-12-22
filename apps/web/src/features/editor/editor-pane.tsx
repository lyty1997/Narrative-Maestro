/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：组合受控 Markdown、同步状态、冲突、逐行比较、保存及丢弃命令。
 */

"use client";
import * as React from "react";
import { scrollToPanel } from "../../ui/use-form-focus.ts";
import { useQueryClient } from "@tanstack/react-query";
import type { ChapterDetailSlotProps } from "../chapters/chapter-detail.tsx";
import { offersVersionSave } from "./startup.ts";
import { canOpenDraft } from "../chapters/draft-basis.ts";
import { useChapterWriting } from "../chapters/writing-context.tsx";
import { LocalComparison } from "../versions/local-comparison.tsx";
import { DraftProposals } from "./draft-proposals.tsx";
import { DraftConflictPanel } from "./conflict-panel.tsx";
import { canRequestDiscard, undoNotice } from "./discard.ts";
import { DiscardDialog } from "./discard-dialog.tsx";
import { DraftBanner, LocalPrivacy } from "./draft-banner.tsx";
import { basisLabel } from "./draft-conflict.ts";
import type { EditorSidebar } from "./editor-sidebar.ts";
import type { EditorSession, EditorView } from "./editor-session.ts";
import { useEditorExit, type FinishEditor } from "./leave-editor.tsx";
import { MarkdownEditor } from "./markdown-editor.tsx";
import { canRequestPublish } from "./publish.ts";
import { createPublishPorts } from "./publish-authority.ts";
import { PublishDialog } from "./publish-dialog.tsx";
import { SyncStatus } from "./sync-status.tsx";
import { useDiscard } from "./use-discard.ts";
import { usePublish } from "./use-publish.ts";
import styles from "./editor.module.css";

export function EditorPane({
  session,
  view,
  slot,
  finish,
  Sidebar
}: Readonly<{
  session: EditorSession;
  view: Extract<EditorView, { kind: "editing" }>;
  slot: ChapterDetailSlotProps;
  finish: FinishEditor;
  Sidebar: EditorSidebar | undefined;
}>): React.ReactNode {
  const { sync } = view;
  const client = useQueryClient();
  const ports = React.useMemo(() => createPublishPorts(client), [client]);
  const publish = usePublish(sync, ports);
  const discard = useDiscard(sync);
  const state = React.useSyncExternalStore(sync.subscribe, sync.getSnapshot, sync.getSnapshot);
  const [compare, show] = React.useState(false);
  const access = useChapterWriting();
  const pending = React.useSyncExternalStore(access.subscribe, access.sidebarPending, access.sidebarPending);
  const setPending = React.useCallback(
    (value: boolean) => {
      if (!sync.signal.aborted && session.sync === sync) access.setSidebarPending(value);
    },
    [access, session, sync]
  );
  const first = React.useRef(true);
  const heading = React.useRef<HTMLHeadingElement>(null);
  const busy = !publish || !discard || !canRequestPublish(publish.state) || !canRequestDiscard(discard.state);
  const current = slot.interactive && canOpenDraft(slot.chapter) && session.matches(view);
  const free = current && !busy && !view.borrowed;
  const writable =
    free && (state.kind === "ready" || state.kind === "saving") && !state.conflict && !!state.edit;
  const offerVersion = state.kind !== "stopped" && offersVersionSave(state.snapshot);
  const canPublish = writable && !pending && sync.canPublish(state.edit);
  const canDiscard = free && !pending && (state.kind === "ready" || state.kind === "conflict");
  const { asking, exit, dialog } = useEditorExit({
    session,
    view,
    finish,
    publish,
    discard,
    canPublish,
    offerVersion,
    pending,
    canDiscard
  });
  const active = writable && !asking;
  const activeNow = React.useCallback(() => session.canWrite(view), [session, view]);
  // 轮询开始前就通知父层保留输入焦点，避免第一个刷新帧把正文置为 inert。
  const reviewInput =
    state.kind === "ready" &&
    state.snapshot.status === "REVIEWING" &&
    slot.chapter.status === "REVIEWING" &&
    (current || session.observingReview(view));
  const retainingInput =
    (state.kind === "saving" || reviewInput) &&
    !busy &&
    !view.borrowed &&
    !asking &&
    canOpenDraft(slot.chapter) &&
    session.owns(view) &&
    !!state.edit &&
    sync.canInput(state.edit);
  const inputAllowed = active || retainingInput;
  const canInput = React.useCallback(() => session.canInput(view), [session, view]);
  const { onEditorInputChange } = slot;
  React.useLayoutEffect(() => {
    session.block(!inputAllowed);
  }, [session, inputAllowed]);
  React.useLayoutEffect(() => {
    if (!retainingInput || !onEditorInputChange) return;
    onEditorInputChange(true);
    return () => {
      onEditorInputChange(false);
    };
  }, [onEditorInputChange, retainingInput]);

  React.useLayoutEffect(() => {
    if (busy || view.borrowed || asking || !slot.interactive || session.signal.aborted) return;
    if (state.kind === "stopped") {
      finish(<p role="alert">本页已停止编辑。请重新打开这一章，查看最新稿件。</p>);
      return;
    }
    const seen = state.conflict?.current ?? state.snapshot;
    const chapter = slot.chapter;
    // 把本次保存读回的临时版本交还控制器。外部审批、回退或另一设备的进展须重新裁决。
    const changed =
      chapter.status !== seen.status ||
      chapter.draft_substate !== seen.draftSubstate ||
      chapter.revision !== seen.baseline.chapter_revision ||
      chapter.draft_revision !== seen.baseline.draft_revision ||
      chapter.git_ref !== seen.baseline.base_git_ref;
    // 结果未知与冲突拥有各自的核实入口，元数据先更新不能代替作者处理。
    if (changed && !current && state.kind === "ready") {
      if (sync.preserveAfterChange(state) && !pending)
        finish(
          <p role="status">
            章节或草稿版本已更新。已保留工作稿，
            {canOpenDraft(chapter) ? "请先确认要保留哪一版。" : "这一章暂时无法编辑。"}
          </p>
        );
      return;
    }
    if (state.kind === "conflict" || state.conflict) {
      first.current = session.intent !== "discard";
      return;
    }
    if (first.current && current) {
      first.current = false;
      heading.current?.focus({ preventScroll: true });
      if (session.intent !== "discard") scrollToPanel(heading.current);
      if (session.intent === "discard" && state.kind === "ready" && canDiscard)
        discard.controller.request(state);
    }
  });
  if (state.kind === "stopped") return null;
  const { edit, snapshot } = state;
  const visible = state.conflict?.current ?? snapshot;
  const offerSave =
    writable && (state.dirty || (!visible.draft.has_unpublished_draft && visible.published === null));
  const awaiting =
    publish?.state.kind === "unknown" ||
    publish?.state.kind === "read_failed" ||
    discard?.state.kind === "unknown" ||
    discard?.state.kind === "read_failed";
  return (
    <section className={styles["pane"]} aria-label="编辑工作稿">
      <h2 ref={heading} tabIndex={-1}>
        编辑章节正文
      </h2>
      <div className={styles["actions"]} role="group" aria-label="工作稿操作">
        {offerSave ? (
          <button
            type="button"
            className={styles["primary"]}
            disabled={state.kind !== "ready" || pending || asking}
            onClick={() => {
              if (state.edit && sync.getSnapshot() === state && activeNow() && !access.sidebarPending())
                void sync.force(state.edit);
            }}
          >
            保存工作稿
          </button>
        ) : null}
        {offerVersion ? (
          <button
            type="button"
            className={state.dirty ? undefined : styles["primary"]}
            disabled={!canPublish}
            onClick={() => {
              if (publish && activeNow() && !access.sidebarPending()) void publish.controller.request(state);
            }}
          >
            保存版本
          </button>
        ) : null}
        <button
          type="button"
          disabled={!slot.interactive || view.borrowed || (busy && !awaiting)}
          className={!offerVersion && !offerSave ? styles["primary"] : undefined}
          onClick={exit}
        >
          退出编辑
        </button>
        <button
          type="button"
          disabled={!canDiscard || state.kind === "conflict"}
          onClick={() => {
            if (canDiscard && !access.sidebarPending() && session.matches(view))
              discard.controller.request(state);
          }}
        >
          丢弃
        </button>
      </div>
      {visible.draft.has_unpublished_draft ? (
        <DraftBanner updated={visible.draft.draft_updated_at}>
          <p>
            已保存的草稿 · 第 {visible.draft.draft_revision} 版{state.dirty ? "。本页还有未同步修改。" : null}
          </p>
        </DraftBanner>
      ) : null}
      <details className={styles["hint"]}>
        <summary>查看工作稿的版本信息</summary>
        <p>{basisLabel(visible.baseline)}</p>
      </details>
      {view.borrowed ? <p role="status">正在确认审核或恢复结果，编辑已暂停。</p> : null}
      {!busy ? <SyncStatus sync={sync} /> : null}
      {!current &&
      !busy &&
      slot.interactive &&
      !view.borrowed &&
      state.kind !== "saving" &&
      state.kind !== "unknown" &&
      state.kind !== "checking" ? (
        <p role="alert">章节已有变化，编辑已暂停。请先复制最新正文，再重新打开本章。</p>
      ) : null}
      {publish ? <PublishDialog {...publish} /> : null}
      {discard ? <DiscardDialog {...discard} /> : null}
      {state.kind === "conflict" && !busy ? (
        <DraftConflictPanel
          sync={sync}
          notice={undoNotice(discard.state, state.error)}
          compare={LocalComparison}
          readOnly={!current}
          {...(canDiscard
            ? {
                onRequestDiscard: (seen) => {
                  const live = sync.conflictState();
                  if (live?.conflict === seen && session.matches(view)) discard.controller.request(live);
                }
              }
            : {})}
        />
      ) : null}
      {edit || pending ? (
        <div className={styles["workspace"]} data-sidebar={!!Sidebar && !state.conflict}>
          {edit && !state.conflict ? (
            <div className={styles["main"]}>
              <DraftProposals
                sync={sync}
                state={state}
                writable={active && !pending}
                canWrite={() => activeNow() && !access.sidebarPending()}
                restoreEmpty={() => {
                  if (canDiscard && activeNow() && !access.sidebarPending())
                    discard.controller.request(state, "undo");
                }}
              />
              {snapshot.published !== null ? (
                <button
                  type="button"
                  aria-expanded={compare}
                  onClick={() => {
                    if (session.owns(view)) show(!compare);
                  }}
                >
                  {compare ? "收起对比" : "对比当前版本"}
                </button>
              ) : null}
              {compare && snapshot.published !== null ? (
                <LocalComparison
                  base={{ label: "正式版", markdown: snapshot.published }}
                  head={{ label: "本页工作稿", markdown: edit.content }}
                />
              ) : null}
              <div
                inert={
                  !inputAllowed &&
                  (busy || view.borrowed || asking || !slot.interactive || state.kind === "saving")
                }
              >
                <MarkdownEditor
                  value={edit.content}
                  mode={
                    state.kind === "failed" ||
                    state.kind === "unknown" ||
                    state.kind === "checking" ||
                    (!current && slot.interactive && state.kind === "ready" && !busy && !view.borrowed)
                      ? "read-only"
                      : "edit"
                  }
                  onChange={(value) => {
                    if (canInput()) sync.change(value);
                  }}
                />
              </div>
            </div>
          ) : null}
          {Sidebar ? (
            <Sidebar
              chapter={slot.chapter}
              inputAllowed={inputAllowed}
              canInput={canInput}
              writable={active}
              signal={sync.signal}
              canWrite={activeNow}
              onPendingChange={setPending}
            />
          ) : null}
        </div>
      ) : null}
      <LocalPrivacy />
      {dialog}
    </section>
  );
}
