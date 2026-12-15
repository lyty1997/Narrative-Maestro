/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：向历史面板提供单一回退入口，独立呈现只读、对账与当前版本。
 */

"use client";
import * as React from "react";
import { scrollToPanel } from "../../ui/use-form-focus.ts";
import { presentApiError } from "../../api/errors.ts";
import type { ChapterDetailSlotProps } from "../chapters/chapter-detail.tsx";
import { ChapterLockUnavailableError } from "../chapters/chapter-lock.ts";
import { DraftReadMismatchError } from "../chapters/draft-read.ts";
import { canStartRevert, type RevertState } from "./revert.ts";
import { RevertInputError } from "./revert-api.ts";
import { RevertChangedError } from "./revert-authority.ts";
import { RevertDialog } from "./revert-dialog.tsx";
import { useRevert } from "./use-revert.ts";
import { VersionPanel } from "./version-panel.tsx";
import type { VersionAction } from "./version-evidence.tsx";
import styles from "./revert.module.css";

function problem(error: unknown): string {
  if (
    error instanceof ChapterLockUnavailableError ||
    error instanceof RevertChangedError ||
    error instanceof RevertInputError ||
    error instanceof DraftReadMismatchError
  )
    return error.message;
  return presentApiError(error).message;
}

function notice(state: RevertState, chapter: ChapterDetailSlotProps["chapter"]): string | null {
  switch (state.kind) {
    case "idle":
    case "ready":
      return null;
    case "busy":
      return "本章的编辑权已被占用。可以继续查看和对比版本，释放后再接手核对。";
    case "checking":
      return "正在申请本章编辑权并核对版本…";
    case "sending":
      return "正在提交回退…";
    case "refreshing":
      return "正在核对正式正文、版本历史与草稿…";
    case "failed":
      return (
        problem(state.error) +
        (state.readError === undefined ? "" : " 最新章节读取失败。" + problem(state.readError))
      );
    case "outcome_unknown":
      return "回退结果尚未确认。请继续确认原操作。" + problem(state.error);
    case "refresh_failed":
      return "回退已确认，读取最新状态失败。请重新读取，无需再次回退。" + problem(state.error);
    case "succeeded": {
      const { result } = state;
      const message =
        result.version.sha === result.operation.previous
          ? "回退已确认。正文相同，沿用原版本。"
          : "回退已确认，已记录新版本。";
      if (
        chapter.revision !== result.revision ||
        chapter.draft_revision !== result.draftRevision ||
        chapter.git_ref !== result.current
      )
        return message + "章节已继续更新，请查看当前版本。";
      const latest = result.current === result.version.sha ? "" : "当前正式版已继续更新。";
      const draft = {
        empty: "",
        current: "草稿来源仍匹配当前正式版。",
        changed: "草稿已保留，章节版本或正文已变化，继续编辑前需确认草稿来源。",
        unknown: "草稿已保留，来源未知，继续编辑前需确认。"
      }[result.draft];
      return message + latest + draft;
    }
  }
}

export function RevertSlot(slot: ChapterDetailSlotProps): React.ReactElement {
  const binding = useRevert(slot);
  const trigger = React.useRef<HTMLButtonElement>(null);
  const feedback = React.useRef<HTMLElement>(null);
  const restore = React.useRef(false);
  const step = binding?.state.kind;
  React.useLayoutEffect(() => {
    if (
      !restore.current ||
      !slot.interactive ||
      step === "checking" ||
      step === "ready" ||
      step === "refreshing" ||
      step === "sending"
    )
      return;
    restore.current = false;
    if (step === "idle") trigger.current?.focus();
    else if (feedback.current) {
      feedback.current.focus({ preventScroll: true });
      scrollToPanel(feedback.current);
    }
  }, [step, slot.interactive]);
  if (!binding) return <VersionPanel {...slot} />;
  const { state, controller, eligible, selection } = binding;
  const action: VersionAction | undefined =
    eligible && canStartRevert(state)
      ? (target) => (
          <button
            ref={trigger}
            type="button"
            onClick={(event) => {
              if (trigger.current !== event.currentTarget) return;
              restore.current = true;
              void controller.open(state, slot.chapter, target);
            }}
          >
            {state.kind === "busy" ? "接手并重新核对版本" : "回退到此版本"}
          </button>
        )
      : undefined;
  const message = notice(state, slot.chapter);
  return (
    <>
      {message ? (
        <section aria-label="版本回退" className={styles["notice"]} ref={feedback} tabIndex={-1}>
          <p
            role={
              state.kind === "failed" || state.kind === "outcome_unknown" || state.kind === "refresh_failed"
                ? "alert"
                : "status"
            }
          >
            {message}
          </p>
          {slot.interactive && state.kind === "outcome_unknown" ? (
            <button
              type="button"
              onClick={() => {
                restore.current = true;
                void controller.resume(state);
              }}
            >
              继续确认原回退
            </button>
          ) : null}
          {slot.interactive && state.kind === "refresh_failed" ? (
            <button
              type="button"
              onClick={() => {
                restore.current = true;
                void controller.retryRead(state);
              }}
            >
              重新读取回退结果
            </button>
          ) : null}
        </section>
      ) : null}
      <VersionPanel {...slot} action={action} selection={selection} />
      {state.kind === "ready" && eligible ? (
        <RevertDialog
          proposal={state}
          cancel={() => {
            controller.cancel(state);
          }}
          confirm={(subject, submit) => {
            void controller.confirm(state, subject, submit);
          }}
        />
      ) : null}
    </>
  );
}
