/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：将获授权的章节入口接到唯一编辑期，分开只读比较、接手和旧登录副本确认。
 */

"use client";

import * as React from "react";
import { useQueryClient } from "@tanstack/react-query";
import { LeaveContext } from "../../ui/leave-guard.tsx";
import { useAuthSession } from "../auth/provider.tsx";
import type { ChapterDetailSlotProps } from "../chapters/chapter-detail.tsx";
import { canOpenDraft } from "../chapters/draft-basis.ts";
import { DraftReadMismatchError } from "../chapters/draft-read.ts";
import { useAvailableChapterBody } from "../chapters/use-chapter-detail.ts";
import { useChapterWriting } from "../chapters/writing-context.tsx";
import { LocalComparison } from "../versions/local-comparison.tsx";
import { DraftBanner, LocalPrivacy } from "./draft-banner.tsx";
import { checkDraftText } from "./draft-text.ts";
import { EditorDialog, EditorCommandError } from "./editor-dialog.tsx";
import { EditorPane } from "./editor-pane.tsx";
import { EditorSession, type EditorIntent, type EditorView } from "./editor-session.ts";
import type { EditorSidebar } from "./editor-sidebar.ts";
import { MarkdownEditor } from "./markdown-editor.tsx";
import styles from "./editor.module.css";

type Reading = Extract<EditorView, { kind: "reading" }>;

function ReadOnly({
  view,
  session,
  Sidebar
}: Readonly<{
  view: Reading;
  session: EditorSession;
  Sidebar: EditorSidebar | undefined;
}>): React.ReactElement {
  const { chapter, draft } = view.read;
  const published = chapter.content_markdown;
  const local = view.snapshot?.local?.working?.content;
  const cloud = draft.draft_content_temp;
  const issue =
    view.snapshot?.textIssue ??
    (published !== undefined ? checkDraftText(published) : null) ??
    (cloud !== null ? checkDraftText(cloud) : null);
  const reasons: Record<Reading["reason"], string> = {
    busy: "本章正在其他页面编辑。对方退出后可接手，接手前会重新核对。",
    unavailable: "浏览器无法取得本章独占编辑权，当前仅可阅读。",
    compare: "在本页对比，草稿不会上传到历史版本接口。",
    text: "已保留完整原文。不能编辑、保存版本或重新送审。",
    corrupt: "无法识别本机副本。已保留原始记录，未载入或覆盖。请先核实本机存储。",
    unpublished: "当前没有可编辑的正式正文或草稿。"
  };
  return (
    <>
      <p role="status">
        {issue}
        {reasons[view.reason]}
        {session.intent === "inspect" && view.snapshot?.local && chapter.status === "USER_REVIEW"
          ? "已核对本机副本。可在审核区再次选择“准备审核决定”以复核提交条件。"
          : null}
      </p>
      {published !== undefined && cloud !== null ? (
        <LocalComparison
          base={{ label: "正式版 A", markdown: published }}
          head={{ label: "云端草稿 B", markdown: cloud }}
        />
      ) : published !== undefined || cloud !== null ? (
        <MarkdownEditor value={published ?? cloud ?? ""} mode="read-only" onChange={() => undefined} />
      ) : null}
      {local !== undefined && local !== cloud ? (
        published !== undefined ? (
          <LocalComparison
            base={{ label: "正式版 A", markdown: published }}
            head={{ label: "本机工作稿 B", markdown: local }}
          />
        ) : (
          <MarkdownEditor value={local} mode="read-only" onChange={() => undefined} />
        )
      ) : null}
      {Sidebar ? (
        <Sidebar
          chapter={chapter}
          inputAllowed={false}
          canInput={() => false}
          writable={false}
          canWrite={() => false}
          onPendingChange={() => undefined}
          signal={session.signal}
        />
      ) : null}
    </>
  );
}

export function EditorSlot({
  Sidebar,
  ...slot
}: Readonly<ChapterDetailSlotProps & { Sidebar?: EditorSidebar }>): React.ReactNode {
  const { chapter, interactive } = slot;
  const client = useQueryClient();
  const access = useChapterWriting();
  const { registerCheckpointConsumer } = useAuthSession();
  const guard = React.useContext(LeaveContext);
  const current = React.useRef<EditorSession | null>(null);
  const [opened, setOpened] = React.useState<{ session: EditorSession; view: EditorView } | null>(null);
  const [notice, inform] = React.useState<React.ReactNode>(null);
  const entry = React.useRef<HTMLButtonElement>(null);
  const restore = React.useRef(false);
  const eligible = canOpenDraft(chapter);
  const { session, view } = opened ?? {};
  const body = useAvailableChapterBody(access.route);
  const content = eligible && interactive ? body : undefined;
  const issue = React.useMemo(
    () =>
      content?.content_markdown !== undefined &&
      content.revision === chapter.revision &&
      content.git_ref === chapter.git_ref
        ? checkDraftText(content.content_markdown)
        : null,
    [chapter.revision, chapter.git_ref, content]
  );

  function finish(message: React.ReactNode, abandon = false): void {
    if (!session || session !== current.current) return;
    current.current = null;
    session.close(abandon);
    setOpened(null);
    inform(message);
    restore.current = true;
  }
  function start(intent: EditorIntent): void {
    if (!eligible || !interactive || current.current !== (session ?? null) || session?.sync) return;
    session?.close();
    const next = new EditorSession(client, access, intent, (after) => {
      if (current.current === next) setOpened({ session: next, view: after });
    });
    current.current = next;
    inform(null);
    setOpened({ session: next, view: next.view });
    void next.open(chapter);
  }
  const inspect = (
    <button
      type="button"
      disabled={!interactive || !eligible}
      onClick={() => {
        start("inspect");
      }}
    >
      核对本机副本
    </button>
  );

  React.useLayoutEffect(() => {
    if (restore.current) {
      restore.current = false;
      entry.current?.focus();
    }
  }, [opened]);

  React.useLayoutEffect(() => {
    if (!session) return;
    const stop = registerCheckpointConsumer({
      async checkpointForAuthTransition() {
        // 备份失败须报告，但已开始的认证切换不能卡在原工作台或跳过其它内存清理。
        try {
          await session.isolate();
        } catch {
          guard?.report();
        }
      }
    });
    return stop;
  }, [guard, registerCheckpointConsumer, session]);

  React.useLayoutEffect(() => {
    function stop(): void {
      const old = current.current;
      current.current = null;
      if (!old) return;
      if (!old.signal.aborted && old.sync && !old.sync.signal.aborted && !old.sync.preserve())
        guard?.report();
      old.close();
    }
    const hide = (): void => {
      if (!current.current) return;
      stop();
      setOpened(null);
      inform(<p role="status">页面已暂停。重新进入时将核对编辑权和草稿。</p>);
    };
    window.addEventListener("pagehide", hide);
    document.addEventListener("freeze", hide);
    return () => {
      window.removeEventListener("pagehide", hide);
      document.removeEventListener("freeze", hide);
      stop();
    };
  }, [access, client, guard]);

  if (!session || !view) {
    if (!eligible && !notice) return null;
    return (
      <div className={styles["entry"]}>
        {notice}
        {eligible ? (
          <>
            <h2>作者编辑</h2>
            {chapter.status === "BACKLOG" && !chapter.has_unpublished_draft ? (
              <p>直接动笔即可，停笔后自动保存工作稿。</p>
            ) : null}
            {chapter.status === "REVIEWING" ? <p>可以继续改稿。检查只针对送去的那一版。</p> : null}
            {chapter.status === "DRAFTING" ? (
              <p>整章生成已暂停。手写时会先核对上次生成的结果，未确认保存前请保留本机副本。</p>
            ) : null}
            {issue ? <p role="status">{issue}正文只读。审核前如需确认上次登录的副本，可在此核对。</p> : null}
            {chapter.has_unpublished_draft ? (
              <DraftBanner updated={chapter.draft_updated_at}>
                <div className={styles["actions"]}>
                  <button
                    type="button"
                    ref={issue ? undefined : entry}
                    className={styles["primary"]}
                    disabled={!interactive || !!issue}
                    onClick={() => {
                      start("edit");
                    }}
                  >
                    继续编辑
                  </button>
                  <button
                    type="button"
                    disabled={!interactive || !!issue}
                    onClick={() => {
                      start("discard");
                    }}
                  >
                    丢弃
                  </button>
                  <button
                    type="button"
                    ref={issue ? entry : undefined}
                    disabled={!interactive}
                    onClick={() => {
                      start("compare");
                    }}
                  >
                    对比当前版本
                  </button>
                  {issue ? inspect : null}
                </div>
              </DraftBanner>
            ) : (
              <div className={styles["actions"]}>
                <button
                  ref={entry}
                  type="button"
                  className={styles["primary"]}
                  disabled={!interactive}
                  onClick={() => {
                    start(issue ? "compare" : "edit");
                  }}
                >
                  {issue
                    ? "查看只读原文"
                    : chapter.status === "BACKLOG"
                      ? "开始写作"
                      : chapter.status === "DRAFTING"
                        ? "改为手写"
                        : "编辑章节正文"}
                </button>
                {issue ? inspect : null}
              </div>
            )}
            <LocalPrivacy />
          </>
        ) : null}
      </div>
    );
  }

  if (view.kind === "editing")
    return <EditorPane session={session} view={view} slot={slot} finish={finish} Sidebar={Sidebar} />;
  if (view.kind === "confirm")
    return (
      <EditorDialog
        title="检查上次登录的本机副本？"
        cancelLabel="暂不检查"
        active={() => session.owns(view)}
        cancel={() => {
          finish(<p role="status">已保留本机副本，未载入或改写。</p>);
        }}
        action={
          <button
            type="button"
            className={styles["primary"]}
            disabled={!eligible || !interactive}
            onClick={() => void session.confirm(view)}
          >
            允许检查本机副本
          </button>
        }
      >
        <p>本机保存了同一账号上次登录的记录。允许后会重新核对权限、原始依据和版本，若有冲突仍需单独确认。</p>
        <LocalPrivacy />
      </EditorDialog>
    );
  return (
    <div className={styles["entry"]}>
      {view.kind === "loading" ? <p role="status">正在核对身份、章节权限和草稿来源…</p> : null}
      {view.kind === "failed" ? (
        <div role="alert">
          {view.error instanceof DraftReadMismatchError ? (
            view.error.message
          ) : (
            <EditorCommandError error={view.error} />
          )}
        </div>
      ) : null}
      {view.kind === "reading" ? <ReadOnly session={session} view={view} Sidebar={Sidebar} /> : null}
      <div className={styles["actions"]}>
        {view.kind === "reading" && view.reason === "compare" && issue ? inspect : null}
        {view.kind === "reading" && (view.reason === "busy" || view.reason === "unavailable") ? (
          session.intent === "inspect" ? (
            inspect
          ) : (
            <button
              type="button"
              disabled={!interactive || !eligible}
              onClick={() => {
                start("edit");
              }}
            >
              接手编辑
            </button>
          )
        ) : null}
        {view.kind === "failed" ? (
          <button
            type="button"
            disabled={!interactive || !eligible}
            onClick={() => {
              start(session.intent === "discard" ? "edit" : session.intent);
            }}
          >
            重新核对
          </button>
        ) : null}
        <button
          type="button"
          onClick={() => {
            finish(null);
          }}
        >
          返回章节
        </button>
      </div>
      <LocalPrivacy />
    </div>
  );
}
