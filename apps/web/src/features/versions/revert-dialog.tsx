/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：让作者核对恢复目标、备注和重审后果，弹窗默认聚焦取消。
 */

"use client";

import * as React from "react";
import { useAuthSession } from "../auth/provider.tsx";
import { formatSessionDate, SessionDate } from "../auth/session-date.tsx";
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
  const { state } = useAuthSession();
  const [subject, setSubject] = React.useState(() =>
    state.kind === "authenticated"
      ? "恢复到 " + formatSessionDate(target.created_at, state.session.user.timezone, "-", true) + " 的版本"
      : "恢复历史版本"
  );
  let warning: string | null = null;
  try {
    revertMessage(subject);
  } catch (error) {
    if (!(error instanceof RevertInputError)) throw error;
    warning = error.message;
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
      <h2 id={heading}>恢复到这个版本？</h2>
      <p>将用所选正文替换当前正式版。正文有变化时会另存一版，历史版本都会保留。</p>
      <dl>
        <dt>当前章节版本</dt>
        <dd>{chapter.revision}</dd>
        <dt>要恢复的版本</dt>
        <dd>
          <SessionDate instant={target.created_at} withTime />
        </dd>
        <dt>这版的备注</dt>
        <dd>{note || "未填写备注"}</dd>
      </dl>
      <details>
        <summary>查看两个版本的编号</summary>
        <p>
          当前正式版 <code>{chapter.git_ref ?? "暂无"}</code>
        </p>
        <p>
          要恢复的版本 <code>{target.sha}</code>
        </p>
      </details>
      {chapter.has_unpublished_draft ? (
        <p className={styles["warning"]}>现有草稿会保留。如果正式版有变化，继续写时可以对比两份稿件。</p>
      ) : null}
      <label className={styles["label"]}>
        恢复说明
        <input
          aria-describedby={warning ? hint : undefined}
          aria-invalid={!!warning}
          value={subject}
          onChange={(event) => {
            setSubject(event.currentTarget.value);
          }}
        />
      </label>
      {warning ? (
        <p id={hint} className={styles["warning"]} role="alert">
          {warning}
        </p>
      ) : null}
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
        <p>没有适用于当前安排和创作意图的审核报告，恢复后会重新送审。</p>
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
          取消恢复
        </button>
        <button
          type="button"
          disabled={!!warning}
          className={styles["confirm"]}
          onClick={() => {
            confirm(subject, submit);
          }}
        >
          确认恢复
        </button>
      </div>
    </dialog>
  );
}
