/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：让作者核对恢复目标、备注和重审后果，弹窗默认聚焦取消。
 */

"use client";

import * as React from "react";
import { SessionDate } from "../auth/session-date.tsx";
import { versionNote } from "./version-evidence.tsx";
import { RevertInputError, revertMessage } from "./revert-api.ts";
import type { RevertProposal } from "./revert-authority.ts";
import styles from "./revert.module.css";

export function RevertDialog({
  proposal,
  cancel,
  confirm
}: Readonly<{
  proposal: RevertProposal;
  cancel: () => void;
  confirm: (subject: string, submit: boolean) => void;
}>): React.ReactElement {
  const { target, chapter, policy } = proposal;
  const note = versionNote(target);
  const dialog = React.useRef<HTMLDialogElement>(null);
  const back = React.useRef<HTMLButtonElement>(null);
  const heading = React.useId();
  const hint = React.useId();
  const [submit, setSubmit] = React.useState(policy.defaultSubmit);
  const [subject, setSubject] = React.useState("恢复到 " + target.sha.slice(0, 10));
  let valid = true;
  let message: string;
  try {
    message = revertMessage(subject);
  } catch (error) {
    if (!(error instanceof RevertInputError)) throw error;
    valid = false;
    message = error.message;
  }
  React.useLayoutEffect(() => {
    const element = dialog.current;
    if (!element) return;
    if (!element.open) element.showModal();
    back.current?.focus();
    return () => {
      if (element.open) element.close();
    };
  }, []);
  return (
    <dialog
      className={styles["dialog"]}
      role="dialog"
      aria-modal="true"
      aria-labelledby={heading}
      ref={dialog}
      onCancel={(event) => {
        event.preventDefault();
        cancel();
      }}
    >
      <h2 id={heading}>确认回退版本</h2>
      <p>把目标正文恢复为正式版。内容变化时会生成新版本，历史记录仍保留。</p>
      <dl>
        <dt>当前章节版本</dt>
        <dd>{chapter.revision}</dd>
        <dt>当前正式版</dt>
        <dd>
          <code>{chapter.git_ref ?? "暂无"}</code>
        </dd>
        <dt>目标版本</dt>
        <dd>
          <SessionDate instant={target.created_at} withTime />
        </dd>
        <dd>
          <code>{target.sha}</code>
        </dd>
        <dt>目标版本备注</dt>
        <dd>{note || "未提供版本说明"}</dd>
        {note !== target.message ? (
          <dd>
            <details>
              <summary>查看完整记录</summary>
              <p>{target.message}</p>
            </details>
          </dd>
        ) : null}
      </dl>
      {chapter.has_unpublished_draft ? (
        <p className={styles["warning"]}>回退会保留草稿，版本变化后需确认草稿来源。</p>
      ) : null}
      <label className={styles["label"]}>
        恢复说明
        <input
          aria-describedby={hint}
          aria-invalid={!valid}
          value={subject}
          onChange={(event) => {
            setSubject(event.currentTarget.value);
          }}
        />
      </label>
      <p id={hint} className={styles["hint"]}>
        {message}
      </p>
      <label className={styles["option"]}>
        <input
          type="checkbox"
          checked={submit}
          disabled={!policy.canDisable}
          onChange={(event) => {
            setSubmit(event.currentTarget.checked);
          }}
        />
        恢复后重新提交审核
      </label>
      {policy.forced ? (
        <p>无法核实当前规则和创作意图已经审核，必须重新提交审核。</p>
      ) : submit ? (
        <p>即使正文相同，也会重新提交审核。</p>
      ) : (
        <p className={styles["warning"]}>
          保留当前章节状态。
          {chapter.status === "USER_REVIEW" ? "若恢复产生新版本，旧报告将无法用于审核决定。" : null}
        </p>
      )}
      <div className={styles["actions"]}>
        <button type="button" ref={back} onClick={cancel}>
          取消回退
        </button>
        <button
          type="button"
          disabled={!valid}
          className={styles["confirm"]}
          onClick={() => {
            confirm(subject, submit);
          }}
        >
          确认回退
        </button>
      </div>
    </dialog>
  );
}
