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
import { canReadDraft } from "../chapters/draft-basis.ts";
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
const pausedNotice = "尚未确认整章生成是否已安全结束，暂时只能阅读。";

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
    busy: "本章已在另一页打开。那边退出编辑后，你就可以在这里继续写。",
    unavailable: "浏览器无法确认有没有其他页面在编辑本章，暂时只能阅读。",
    compare: chapter.status === "DRAFTING" ? pausedNotice : "草稿只在这台设备上对比。",
    ineligible: chapter.status === "DRAFTING" ? pausedNotice : "未能确认本章可新建工作稿，暂时只能阅读。",
    text: "已保留完整原文。不能编辑、保存版本或重新送审。",
    corrupt: "读不到这台设备上的草稿，原有副本已保留。",
    unpublished: "当前没有可编辑的正式正文或草稿。"
  };
  return (
    <>
      <p role="status">
        {issue}
        {reasons[view.reason]}
        {session.intent === "inspect" && view.snapshot?.local && chapter.status === "USER_REVIEW"
          ? "本机副本已检查，请回到审核区再次选择“准备审核决定”。"
          : null}
      </p>
      {published !== undefined && cloud !== null ? (
        <LocalComparison
          base={{ label: "正式版", markdown: published }}
          head={{ label: "已保存的草稿", markdown: cloud }}
        />
      ) : published !== undefined || cloud !== null ? (
        <MarkdownEditor value={published ?? cloud ?? ""} mode="read-only" onChange={() => undefined} />
      ) : null}
      {local !== undefined && local !== cloud ? (
        published !== undefined ? (
          <LocalComparison
            base={{ label: "正式版", markdown: published }}
            head={{ label: "本机工作稿", markdown: local }}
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
  const eligible = canReadDraft(chapter);
  const paused = eligible && chapter.status === "DRAFTING";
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
      inform(<p role="status">编辑已暂停，重新打开本章后可查看最新草稿。</p>);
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
    if (paused) {
      const actions = (
        <div className={styles["actions"]}>
          <button
            type="button"
            ref={entry}
            className={styles["primary"]}
            disabled={!interactive}
            onClick={() => {
              start("edit");
            }}
          >
            核实后手写
          </button>
          {chapter.has_unpublished_draft || chapter.git_ref !== null ? (
            <button
              type="button"
              disabled={!interactive}
              onClick={() => {
                start("compare");
              }}
            >
              查看只读原文
            </button>
          ) : null}
        </div>
      );
      return (
        <div className={styles["entry"]}>
          {notice}
          <p role="status">生成已暂停。手写前将核实整章生成是否已安全结束。</p>
          {chapter.has_unpublished_draft ? (
            <DraftBanner updated={chapter.draft_updated_at} readOnly>
              {actions}
            </DraftBanner>
          ) : (
            actions
          )}
        </div>
      );
    }
    if (!eligible && !notice) return null;
    return (
      <div className={styles["entry"]}>
        {notice}
        {eligible ? (
          <>
            <h2>作者编辑</h2>
            {chapter.status === "BACKLOG" && !chapter.has_unpublished_draft ? (
              <p>核实本章可以开写后，停笔时会自动保存工作稿。</p>
            ) : null}
            {chapter.status === "REVIEWING" ? <p>可以继续改稿。检查只针对送去的那一版。</p> : null}
            {issue ? (
              <p role="status">{issue}正文暂时只读。你可以查看上次登录时留在这台设备上的草稿。</p>
            ) : null}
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
                  {issue ? "查看只读原文" : chapter.status === "BACKLOG" ? "开始写作" : "编辑章节正文"}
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
          finish(<p role="status">本机副本已保留。</p>);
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
        <p>这台设备上还有你上次登录时留下的草稿。如果两份稿件不同，你可以对比后再选。</p>
        <LocalPrivacy />
      </EditorDialog>
    );
  return (
    <div className={styles["entry"]}>
      {view.kind === "loading" ? <p role="status">正在打开本章草稿…</p> : null}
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
        {view.kind === "reading" && view.reason === "compare" && issue && !paused ? inspect : null}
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
