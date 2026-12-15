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
  const [subject, setSubject] = React.useState(proposal.subject);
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
          ? "正文与当前正式版相同，保存时仍会同步这份原文。"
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
            placeholder={proposal.subject}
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
        <summary>查看保存依据</summary>
        <p className={styles["basis"]}>
          {basisLabel(seen.baseline)} · 规则第 {policy.rule?.revision} 版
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
          <p className={styles["warning"]}>
            当前规则或创作意图与已有审核依据不一致，或缺少可核验的报告。必须重新提交审核。
          </p>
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
          <p className={styles["warning"]}>
            如果保存产生新版本，原报告将不能用于审核决定。勾选上方选项即可重新提交审核。
          </p>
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
      return <p role="status">正在核对本章规则…</p>;
    case "confirming":
      return <Confirm controller={controller} proposal={state} trigger={trigger} />;
    case "flushing":
      return <p role="status">正在备份本机工作稿、同步正文并核实规则…</p>;
    case "sending":
      return <p role="status">正在提交保存版本请求…</p>;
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
              ? "保存版本结果未知，继续核对只会使用原请求。"
              : state.kind === "read_failed"
                ? "已收到成功回执，仍需重读核实正式版和草稿。"
                : "未完成保存版本，请核对当前正文和规则。"}
          </p>
          <p>尚未替换本机发布备份。</p>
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
              重新读取版本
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
        已保存版本。{reused ? "已复用原版本。" : null}
        {submitted ? "已提交审核，请查看最新审核进度。" : null}
      </p>
      {backedUp ? (
        <p>已更新本机发布备份，保留 7 天。</p>
      ) : (
        <p className={styles["warning"]}>
          {matched
            ? "未能确认本机发布备份，请检查本机存储及工作稿。"
            : "服务器已有后续修改，未替换本机备份。"}
        </p>
      )}
    </div>
  );
}
