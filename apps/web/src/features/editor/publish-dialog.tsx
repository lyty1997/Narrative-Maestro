/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：在版本保存前展示原文、重审依据与选项，分开提示服务端结果和本地备份。
 */

"use client";

import * as React from "react";
import { EditorDialog, EditorCommandError } from "./editor-dialog.tsx";
import { basisLabel } from "./draft-conflict.ts";
import type { PublishController, PublishProposal } from "./publish.ts";
import { publishMessage, PublishInputError } from "./publish-api.ts";
import { PublishChangedError } from "./publish-authority.ts";
import type { BoundPublish } from "./use-publish.ts";
import styles from "./editor-dialog.module.css";

function Confirm({
  controller,
  proposal,
  trigger
}: Readonly<{
  controller: PublishController;
  proposal: PublishProposal;
  trigger: Element | null;
}>): React.ReactNode {
  const { seen, policy, suggestion } = proposal;
  const [subject, setSubject] = React.useState("");
  const [submit, setSubmit] = React.useState(proposal.initialSubmit);
  const note = React.useId(),
    explain = React.useId();
  let warning: string | null = null;
  try {
    publishMessage(seen.status, subject.trim() || proposal.subject, submit);
  } catch (error) {
    if (!(error instanceof PublishInputError)) throw error;
    warning = error.message;
  }
  if (!controller.active(proposal)) return null;
  return (
    <EditorDialog
      title="保存版本"
      trigger={trigger}
      cancelLabel="返回编辑"
      active={() => controller.active(proposal)}
      cancel={() => {
        controller.cancel(proposal);
      }}
      action={
        <button
          type="button"
          className={styles["primary"]}
          disabled={!!warning}
          onClick={() => void controller.confirm(proposal, subject, submit)}
        >
          确认保存
        </button>
      }
    >
      <p>
        {proposal.edit.content === seen.published
          ? "正文与当前正式版相同，保存后会沿用原版本。"
          : "先同步这份工作稿，再保存为正式版。"}
      </p>
      <details className={styles["copy"]}>
        <summary>查看待保存的正文</summary>
        <pre tabIndex={0}>{proposal.edit.content === "" ? "（空内容）" : proposal.edit.content}</pre>
      </details>
      <details className={styles["copy"]}>
        <summary>填写版本备注（可选）</summary>
        <label className={styles["subject"]}>
          版本备注（可选）
          <input
            value={subject}
            autoComplete="off"
            placeholder="留空使用默认备注"
            onChange={(e) => {
              setSubject(e.currentTarget.value);
            }}
            aria-invalid={!!warning}
            aria-describedby={warning ? note : undefined}
          />
        </label>
      </details>
      {warning ? (
        <p id={note} role="alert" className={styles["warning"]}>
          {warning}
        </p>
      ) : null}
      <details className={styles["copy"]}>
        <summary>查看本次保存的版本</summary>
        <p className={styles["basis"]}>
          {basisLabel(seen.baseline)} · 本章安排第 {policy.rule?.revision} 版
        </p>
      </details>
      <label className={styles["choice"]}>
        <input
          type="checkbox"
          checked={submit}
          aria-describedby={explain}
          disabled={!policy.canDisable}
          onChange={(e) => {
            setSubmit(e.currentTarget.checked);
          }}
        />
        保存后重新提交审核
      </label>
      <div id={explain} aria-live="polite">
        {policy.forced ? (
          <p className={styles["warning"]}>没有适用于当前安排和创作意图的审核报告，保存后会重新送审。</p>
        ) : suggestion.reason ? (
          <p className={styles["suggestion"]}>{suggestion.reason}，建议重审。</p>
        ) : null}
        {seen.status === "APPROVED" ? (
          <p className={styles["warning"]}>
            {submit ? "当前章节已通过。确认后会重新进入审核。" : "这次保存将保留已通过状态。"}
          </p>
        ) : submit ? (
          <p>审核完成后，请查看新报告再作决定。</p>
        ) : (
          <p className={styles["warning"]}>保存为新版本后，旧报告只供查看。想审核新稿，请勾选上方选项。</p>
        )}
      </div>
    </EditorDialog>
  );
}

function Failure({ error }: Readonly<{ error: unknown }>): React.ReactElement {
  return error instanceof PublishChangedError || error instanceof PublishInputError ? (
    <p>{error.message}</p>
  ) : (
    <EditorCommandError error={error} />
  );
}

export function PublishDialog({ controller, state, trigger }: Readonly<BoundPublish>): React.ReactNode {
  switch (state.kind) {
    case "preparing":
      return <p role="status">正在查看本章安排…</p>;
    case "confirming":
      return <Confirm controller={controller} proposal={state} trigger={trigger} />;
    case "flushing":
      return <p role="status">正在备份工作稿并同步正文…</p>;
    case "sending":
      return <p role="status">正在保存正式版…</p>;
    case "checking":
      return <p role="status">正在核对正式版、草稿与审核进度…</p>;
    case "succeeded":
      return (
        <Published
          reused={state.publication.reused}
          matched={!!state.publication.basis}
          backedUp={state.backedUp}
          submitted={state.submitted}
        />
      );
    case "failed":
    case "unknown":
    case "read_failed":
      return (
        <div role="alert" className={styles["notice"]}>
          <p>
            {state.kind === "unknown"
              ? "还不能确定正式版是否已保存。可以继续查看这次的保存结果。"
              : state.kind === "read_failed"
                ? "保存已完成，还需确认正式版和草稿的最新内容。"
                : "未能保存正式版，请查看当前正文和本章安排。"}
          </p>
          <p>本机的正式版备份没有更新。</p>
          <Failure error={state.error} />
          {state.kind === "failed" && state.readError !== undefined ? (
            <Failure error={state.readError} />
          ) : null}
          {state.kind === "unknown" ? (
            <button type="button" onClick={() => void controller.reconcile(state)}>
              继续核对保存结果
            </button>
          ) : null}
          {state.kind === "read_failed" ? (
            <button type="button" onClick={() => void controller.recheck(state)}>
              刷新版本
            </button>
          ) : null}
        </div>
      );
    case "idle":
    case "stopped":
      return null;
  }
}

export function Published({
  reused,
  matched,
  backedUp,
  submitted
}: Readonly<{
  reused: boolean;
  matched: boolean;
  backedUp: boolean;
  submitted: boolean;
}>): React.ReactElement {
  return (
    <div role="status">
      <p>
        已保存版本。{reused ? "正文没有变化，已沿用原版本。" : null}
        {submitted ? "已提交审核，请查看最新审核进度。" : null}
      </p>
      {backedUp ? (
        <p>正式版已备份到本机，保留 7 天。</p>
      ) : (
        <p className={styles["warning"]}>
          {matched
            ? "还不能确定这台设备是否备份了新版本，请查看工作稿。"
            : "作品里已有更新的版本。本机仍保留上次的备份。"}
        </p>
      )}
    </div>
  );
}
