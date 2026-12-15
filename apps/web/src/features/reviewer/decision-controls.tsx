/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：以控制器允许的动作呈现申请、未预选的决定、确认和同键对账。
 */

"use client";

import type { ReviewDecision } from "@narrative-maestro/shared";
import * as React from "react";
import { scrollToPanel } from "../../ui/use-form-focus.ts";
import type { DecisionControls } from "./use-reviewer.ts";
import styles from "./review.module.css";

const choices = { APPROVED: "确认通过", REVISING: "修改章节", BLOCKED: "阻塞并修复上游" } satisfies Record<
  ReviewDecision,
  string
>;
const consequences = {
  APPROVED: "只通过上方的正式正文。",
  REVISING: "章节将退回修改，下一步由作者发起重新生成。",
  BLOCKED: "本章将暂停，暂不能编辑或重新生成。修改大纲或本章安排后，本章也不会自动恢复。"
} satisfies Record<ReviewDecision, string>;

export function DecisionArea({
  controls
}: Readonly<{ controls: DecisionControls }>): React.ReactElement | null {
  const { action, state, message } = controls;
  const section = React.useRef<HTMLElement>(null);
  const restore = React.useRef(false);
  const selected = action.kind === "choose" ? action.selected : null;
  React.useLayoutEffect(() => {
    const container = section.current;
    if (!selected || !container?.contains(container.ownerDocument.activeElement)) return;
    scrollToPanel(container, "nearest");
  }, [selected]);
  React.useLayoutEffect(() => {
    if (!restore.current || action.kind === "none" || !section.current) return;
    restore.current = false;
    const doc = section.current.ownerDocument;
    // 异步核对时作者可能已经移开焦点，此时不把焦点抢回。
    if (doc.activeElement === doc.body || doc.activeElement === section.current) {
      section.current.querySelector("button")?.focus();
      scrollToPanel(section.current, "nearest");
    }
  }, [action.kind]);
  if (!message && action.kind === "none") return null;
  const alert =
    state.kind === "changed" ||
    state.kind === "rejected" ||
    state.kind === "unsafe" ||
    state.kind === "refresh_failed" ||
    state.kind === "outcome_unknown";
  return (
    <section ref={section} className={styles["decision"]} aria-label="作者决定" tabIndex={-1}>
      {message ? <p role={alert ? "alert" : "status"}>{message}</p> : null}
      {action.kind === "none" ? null : action.kind === "choose" ? (
        <>
          <p>
            审核建议仅供参考。选「修改章节」会退回本章，下一步是整章重新生成。想亲手改字，请取消决定后到下方编辑正文。
          </p>
          <div className={styles["actions"]} role="group" aria-label="选择本次决定">
            {action.decisions.map((value) => (
              <button
                key={value}
                type="button"
                aria-pressed={action.selected === value}
                onClick={() => {
                  action.select(value);
                }}
              >
                {choices[value]}
              </button>
            ))}
          </div>
          {action.selected ? (
            <p role="status">
              {consequences[action.selected]}
              {action.hasDraft
                ? action.selected === "APPROVED"
                  ? "工作稿 B 将保留，不会发布或通过。"
                  : "工作稿 B 将保留，但暂不可编辑。"
                : null}
            </p>
          ) : null}
          <div className={styles["actions"]}>
            <button
              type="button"
              onClick={() => {
                restore.current = true;
                action.cancel();
              }}
            >
              取消决定
            </button>
            {action.confirm && action.selected ? (
              <button type="button" className={styles["primary"]} onClick={action.confirm}>
                {action.selected === "APPROVED" && action.hasDraft
                  ? "通过并保留草稿"
                  : `提交决定 · ${choices[action.selected]}`}
              </button>
            ) : null}
          </div>
        </>
      ) : (
        <button
          type="button"
          className={styles["primary"]}
          onClick={() => {
            restore.current = true;
            action.run();
          }}
        >
          {action.kind === "refresh"
            ? "重新读取最新章节"
            : action.kind === "continue"
              ? "继续确认"
              : state.kind === "busy"
                ? "接手并重新核对"
                : "准备审核决定"}
        </button>
      )}
    </section>
  );
}
