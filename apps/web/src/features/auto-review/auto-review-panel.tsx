"use client";

/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：按自动审核观察模型展示阶段、只读短编号、错误与手工刷新入口。
 */

import * as React from "react";
import { formatErrorMessage, shortenErrorReference } from "../../api/errors.ts";
import type { ChapterDetailSlotProps } from "../chapters/chapter-detail.tsx";
import { useAutoReview } from "./use-auto-review.ts";
import styles from "./auto-review-panel.module.css";

const titles = {
  queued: "等待自动审核",
  running: "自动审核中",
  retrying: "正在重试",
  failed: "自动审核失败"
} as const;

const progressText = {
  loading: "正在查看审核进度…",
  active: "本页会自动更新审核状态。",
  error: "暂时无法更新审核状态，本页会继续尝试。",
  hidden: "页面已隐藏，自动刷新已暂停。",
  refresh_paused: "本页已暂停自动刷新。"
} as const;

export function AutoReviewPanel(slot: ChapterDetailSlotProps): React.ReactElement | null {
  const { state, progress, refresh } = useAutoReview(slot);
  const button = React.useRef<HTMLButtonElement>(null);
  const restore = React.useRef<string | null>(null);
  const requestId = "requestId" in state ? state.requestId : undefined;
  React.useLayoutEffect(() => {
    // 刷新时章节槽位暂时冻结。只把键盘焦点还给同一请求，用户已移开时不抢回焦点。
    if (restore.current !== requestId || progress?.phase === "hidden" || progress?.error !== undefined)
      restore.current = null;
    const target = button.current;
    if (!target || !restore.current) return;
    restore.current = null;
    if (target.ownerDocument.activeElement === target.ownerDocument.body)
      target.focus({ preventScroll: true });
  }, [requestId, progress, refresh]);
  if (state.kind === "hidden") return null;
  if (state.kind === "legacy_unresolved")
    return (
      <p className={styles["notice"]} role="status">
        这份旧审核缺少版本记录，暂时无法确认审核进度。
      </p>
    );
  if (!("requestId" in state))
    return (
      <p className={styles["notice"]} role="alert">
        自动审核信息不完整，暂时无法显示审核状态。
      </p>
    );
  const failed = state.kind === "failed";
  return (
    <div className={styles["panel"]}>
      <div className={styles["row"]}>
        <div className={styles["stage"]} role="status" data-stage={state.kind}>
          <h2>{titles[state.kind]}</h2>
        </div>
        {refresh ? (
          <button
            type="button"
            ref={button}
            onClick={(event) => {
              const target = event.currentTarget;
              if (target.ownerDocument.activeElement === target) restore.current = state.requestId;
              refresh();
            }}
          >
            刷新状态
          </button>
        ) : null}
      </div>
      {failed ? (
        // 错误编号来自严格状态，参数可包含用户文本，不代入通用文案。
        <p className={styles["notice"]} role="alert">
          {formatErrorMessage(state.errorCode)}
        </p>
      ) : progress ? (
        <p className={styles["note"]}>
          {progress.phase === "refresh_paused" && progress.error !== undefined
            ? "刷新失败，当前显示的是上次的审核进度。"
            : progressText[progress.phase]}
        </p>
      ) : null}
      <p className={styles["note"]}>{state.sourceLabel}后发起的审核</p>
      <details>
        <summary>查看审核编号</summary>
        <dl className={styles["facts"]}>
          <div>
            <dt>请求编号</dt>
            <dd>{shortenErrorReference(state.requestId)}</dd>
          </div>
          {"taskId" in state ? (
            <div>
              <dt>任务编号</dt>
              <dd>{shortenErrorReference(state.taskId)}</dd>
            </div>
          ) : null}
        </dl>
      </details>
    </div>
  );
}
