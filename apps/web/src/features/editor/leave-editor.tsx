/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：将退出编辑、站内导航和主动登出交还给本次修改与已有保存、丢弃流程。
 */

"use client";

import * as React from "react";
import { downloadText } from "../../ui/download-text.ts";
import { LeaveContext, type LeaveRequest } from "../../ui/leave-guard.tsx";
import { EditorDialog } from "./editor-dialog.tsx";
import type { EditorSession, EditorView } from "./editor-session.ts";
import type { BoundDiscard } from "./use-discard.ts";
import type { BoundPublish } from "./use-publish.ts";
import { Published } from "./publish-dialog.tsx";
import { Discarded } from "./discard-dialog.tsx";
import styles from "./editor-dialog.module.css";

export type FinishEditor = (notice: React.ReactNode, abandon?: boolean) => void;
interface Prompt {
  readonly logout: boolean;
  readonly backedUp: boolean;
  readonly proceed: () => void;
  readonly trigger: Element | null;
  readonly restore: () => void;
}
interface Actions {
  readonly session: EditorSession;
  readonly view: Extract<EditorView, { kind: "editing" }>;
  readonly finish: FinishEditor;
  readonly publish: BoundPublish | null;
  readonly discard: BoundDiscard | null;
  readonly pending: boolean;
  readonly canPublish: boolean;
  readonly offerVersion: boolean;
  readonly canDiscard: boolean;
}

export function useEditorExit(actions: Actions): {
  readonly dialog: React.ReactNode;
  readonly exit: () => void;
  readonly asking: boolean;
} {
  const { session, view, finish, publish, discard, pending, canPublish, canDiscard } = actions;
  const guard = React.useContext(LeaveContext);
  const { sync } = view;
  const [prompt, ask] = React.useState<Prompt | null>(null);
  const [message, report] = React.useState<"retry" | "download" | "failed" | null>(null);
  const awaiting = React.useRef<Prompt | null>(null);
  const request = React.useRef<LeaveRequest | null>(null);
  const next = React.useRef<{ command: "publish" | "discard"; proceed: () => void } | null>(null);
  const detach = React.useRef<(() => void) | undefined>(undefined);

  function end(notice: React.ReactNode, proceed?: () => void, abandon = false): void {
    if (session.signal.aborted) return;
    detach.current?.();
    detach.current = undefined;
    awaiting.current = null;
    next.current = null;
    finish(notice, abandon);
    proceed?.();
  }

  React.useEffect(() => {
    if (!pending) return;
    function warn(event: BeforeUnloadEvent): void {
      if (!sync.signal.aborted) event.preventDefault();
    }
    window.addEventListener("beforeunload", warn);
    return () => {
      window.removeEventListener("beforeunload", warn);
    };
  }, [pending, sync]);

  React.useLayoutEffect(() => {
    const owner: LeaveRequest = (reason, proceed) => {
      if (awaiting.current || !session.owns(view)) return;
      const state = sync.getSnapshot();
      if (state.kind === "stopped") return;
      const logout = reason === "logout";
      const restore = logout ? sync.pauseForLogout() : () => undefined;
      if (!restore) return;
      const backedUp = logout && sync.preserve();
      if (backedUp && !pending) {
        end(null, proceed);
        return;
      }
      const current = { logout, backedUp, proceed, trigger: document.activeElement, restore };
      awaiting.current = current;
      report(null);
      ask(current);
    };
    request.current = owner;
    return () => {
      request.current = null;
    };
  });
  React.useLayoutEffect(() => {
    const stop = guard?.bind((reason, proceed) => {
      request.current?.(reason, proceed);
    });
    detach.current = stop;
    return () => {
      stop?.();
      detach.current = undefined;
    };
  }, [guard, session]);

  const pub = publish?.state,
    dis = discard?.state;
  React.useLayoutEffect(() => {
    if (pub?.kind === "succeeded") {
      const later = next.current?.command === "publish" && pub.backedUp ? next.current.proceed : undefined;
      end(
        <Published
          reused={pub.publication.reused}
          matched={!!pub.publication.basis}
          backedUp={pub.backedUp}
          submitted={pub.submitted}
        />,
        later
      );
    } else if (dis?.kind === "succeeded") {
      end(
        <Discarded discarded={dis.discarded} undo={dis.undo === true} />,
        next.current?.command === "discard" ? next.current.proceed : undefined
      );
    } else if (next.current) {
      const command = next.current.command === "publish" ? pub : dis;
      // 取消或拒绝后再次保存是另一项操作，不能沿用旧的导航目的地。
      if (command?.kind === "idle" || command?.kind === "failed" || command?.kind === "stopped")
        next.current = null;
    }
  });

  function exit(): void {
    request.current?.("route", () => undefined);
  }
  if (!prompt) return { dialog: null, exit, asking: false };
  const active = (): boolean => awaiting.current === prompt && session.owns(view);
  function cancel(current: Prompt): void {
    if (!active()) return;
    awaiting.current = null;
    current.restore();
    ask(null);
  }
  function keep(current: Prompt): void {
    if (!active()) return;
    if (sync.preserve() && active())
      end(
        current.logout ? null : (
          <p role="status">
            已退出编辑，保留现有副本。{pending ? "已退出创作意图编辑，请查看最新的本章安排。" : null}
            再次打开时会检查有没有更新的草稿。
          </p>
        ),
        current.proceed
      );
    else report("retry");
  }
  function command(current: Prompt, kind: "publish" | "discard"): void {
    if (!active() || current.logout) return;
    const state = sync.getSnapshot();
    if (state.kind === "stopped") return;
    if ((kind === "publish" && !canPublish) || (kind === "discard" && !canDiscard)) return;
    next.current = { command: kind, proceed: current.proceed };
    cancel(current);
    if (kind === "publish") void publish?.controller.request(state);
    else discard?.controller.request(state);
  }
  const state = sync.getSnapshot();
  const edit = state.kind === "stopped" ? null : state.edit;
  const cannotSave = (prompt.logout && !prompt.backedUp) || message !== null;
  const dialog = (
    <EditorDialog
      title={prompt.logout ? "退出前如何保留最新修改？" : "离开正文编辑？"}
      trigger={prompt.trigger}
      active={active}
      cancelLabel={prompt.logout ? "取消退出" : "继续编辑"}
      cancel={() => {
        cancel(prompt);
      }}
      action={
        <>
          {prompt.logout ? (
            <>
              <button
                type="button"
                onClick={() => {
                  keep(prompt);
                }}
              >
                {cannotSave ? "重试备份并退出" : "保留正文并退出登录"}
              </button>
              {edit && cannotSave ? (
                <button
                  type="button"
                  onClick={() => {
                    const latest = sync.getSnapshot();
                    if (!active() || latest.kind === "stopped" || latest.edit !== edit) return;
                    try {
                      downloadText(edit.content, "本页未保存的正文.md");
                      report("download");
                    } catch {
                      report("failed");
                    }
                  }}
                >
                  导出本页正文
                </button>
              ) : null}
              {message === "download" ? (
                <button
                  type="button"
                  className={styles["primary"]}
                  onClick={() => {
                    if (active()) end(null, prompt.proceed, true);
                  }}
                >
                  已确认文件完整，退出登录
                </button>
              ) : null}
              {cannotSave ? (
                <button
                  type="button"
                  className={styles["danger"]}
                  onClick={() => {
                    if (active()) end(null, prompt.proceed, true);
                  }}
                >
                  放弃未备份的修改并退出登录
                </button>
              ) : null}
            </>
          ) : (
            <>
              <button
                type="button"
                disabled={!canDiscard}
                onClick={() => {
                  command(prompt, "discard");
                }}
              >
                丢弃改动
              </button>
              <button
                type="button"
                className={actions.offerVersion ? undefined : styles["primary"]}
                onClick={() => {
                  keep(prompt);
                }}
              >
                保留草稿稍后再编
              </button>
              {actions.offerVersion ? (
                <button
                  type="button"
                  className={styles["primary"]}
                  disabled={!canPublish}
                  onClick={() => {
                    command(prompt, "publish");
                  }}
                >
                  保存为版本
                </button>
              ) : null}
            </>
          )}
        </>
      }
    >
      {pending ? (
        <p role="alert" className={styles["warning"]}>
          创作意图还有改动。备份和导出只包含正文，离开后未保存的意图会丢失。如果刚点过保存，请回来查看结果。
        </p>
      ) : null}
      {cannotSave ? (
        <p role="alert" className={styles["warning"]}>
          最新修改还没有备份。上次的本机备份和已保存的草稿会保留。
        </p>
      ) : null}
      {prompt.logout ? (
        <p>
          取消可以回到当前正文。
          {cannotSave ? "导出后，打开文件确认正文完整再退出。" : null}
        </p>
      ) : (
        <p>
          保留草稿不会改动正式版。
          {state.kind !== "ready" ? "草稿还有改动待确认，下次打开时请查看最新版本。" : null}
        </p>
      )}
      {message === "failed" ? <p role="alert">未能发起下载，请取消退出并复制正文。</p> : null}
      {message === "download" ? <p role="status">下载完成后，请确认正文完整再退出。</p> : null}
    </EditorDialog>
  );
  return { dialog, exit, asking: true };
}
