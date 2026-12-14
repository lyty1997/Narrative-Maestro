/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：向审核面板注入工作台的持有权、只读工作稿比较和状态切换后的原操作回执。
 */

"use client";
import * as React from "react";
import { presentApiError } from "../../api/errors.ts";
import { withQueryReadTimeout } from "../../api/query-cache.ts";
import { DecisionArea } from "../reviewer/decision-controls.tsx";
import { ReviewPanel } from "../reviewer/review-panel.tsx";
import {
  bindDecisions,
  useReviewSession,
  useReviewReading,
  type ReviewSession,
  type ReviewReading
} from "../reviewer/use-reviewer.ts";
import { LocalComparison } from "../versions/local-comparison.tsx";
import type { ChapterDetailSlotProps } from "./chapter-detail.tsx";
import { DraftReadMismatchError } from "./draft-read.ts";
import { useChapterWriting } from "./writing-context.tsx";
import styles from "../reviewer/review.module.css";

type Preview =
  | { kind: "closed" | "loading" }
  | { kind: "failed"; message: string }
  | { kind: "comparing"; markdown: string };
function Comparison({
  chapter,
  markdown,
  release
}: Readonly<{
  chapter: ChapterDetailSlotProps["chapter"];
  markdown: string;
  release: (() => void) | null;
}>): React.ReactElement {
  const access = useChapterWriting();
  const [state, setState] = React.useState<Preview>({ kind: "closed" });
  const pending = React.useRef<AbortController | null>(null);
  const back = React.useRef<HTMLButtonElement>(null);
  const show = React.useRef<HTMLButtonElement>(null);
  const focus = React.useRef(false);
  React.useLayoutEffect(
    () => () => {
      pending.current?.abort();
    },
    []
  );
  React.useLayoutEffect(() => {
    if (!focus.current) return;
    focus.current = false;
    (state.kind === "closed" ? show : back).current?.focus();
  }, [state]);
  function close(): void {
    pending.current?.abort();
    pending.current = null;
    focus.current = true;
    setState({ kind: "closed" });
  }
  function open(): void {
    if (pending.current) return;
    // 浏览两份原文无需独占权。已进入确认时先撤销选择，返回后仍须重新核对。
    release?.();
    const owner = new AbortController();
    pending.current = owner;
    focus.current = true;
    setState({ kind: "loading" });
    void withQueryReadTimeout(owner.signal, (signal) => access.preview(chapter, signal)).then(
      (draft) => {
        if (owner.signal.aborted) return;
        setState(
          draft === null
            ? { kind: "failed", message: "当前没有可用的工作稿，请重新核对。" }
            : { kind: "comparing", markdown: draft }
        );
      },
      (error: unknown) => {
        if (!owner.signal.aborted)
          setState({
            kind: "failed",
            message: error instanceof DraftReadMismatchError ? error.message : presentApiError(error).message
          });
      }
    );
  }
  return (
    <section aria-label="审核对象" className={styles["context"]}>
      <p>本次决定只针对正式版 A。工作稿 B 已保留，尚未发布。</p>
      {state.kind === "closed" ? (
        <button type="button" ref={show} onClick={open}>
          对比正式版与工作稿
        </button>
      ) : (
        <>
          <button type="button" ref={back} onClick={close}>
            返回审核
          </button>
          {state.kind === "comparing" ? (
            <LocalComparison
              base={{ label: "正式版 A", markdown }}
              head={{ label: "工作稿 B", markdown: state.markdown }}
            />
          ) : state.kind === "failed" ? (
            <p role="alert">{state.message}</p>
          ) : (
            <p role="status">正在读取工作稿…</p>
          )}
        </>
      )}
    </section>
  );
}
function CurrentReview({
  slot,
  session
}: Readonly<{
  slot: ChapterDetailSlotProps;
  session: ReviewSession & { report: ReviewReading["report"] };
}>): React.ReactElement {
  const reading = useReviewReading(slot, session);
  const action = reading.controls.action;
  const access = useChapterWriting();
  // 返回比较时先取消决定，只有本机稿也应继续显示。修改代次变化即卸载旧比较。
  const local = React.useSyncExternalStore(access.subscribe, access.localGeneration, () => null);
  const hasDraft =
    action.kind === "choose" ? action.hasDraft : slot.chapter.has_unpublished_draft || local !== null;
  const comparison =
    reading.current &&
    reading.markdown !== null &&
    hasDraft &&
    (action.kind === "choose" || action.kind === "acquire") ? (
      <Comparison
        key={`${slot.chapter.revision}:${slot.chapter.draft_revision}:${slot.chapter.git_ref}:${slot.chapter.latest_review?.id}:${local}`}
        chapter={slot.chapter}
        markdown={reading.markdown}
        release={action.kind === "choose" ? action.cancel : null}
      />
    ) : null;
  return <ReviewPanel reading={reading} comparison={comparison} />;
}

export function ReviewerSlot(slot: ChapterDetailSlotProps): React.ReactElement | null {
  const access = useChapterWriting();
  const session = useReviewSession(slot, access);
  if (session.report.kind === "hidden")
    return <DecisionArea controls={bindDecisions(session.bound, null, slot.interactive)} />;
  return <CurrentReview slot={slot} session={{ ...session, report: session.report }} />;
}
