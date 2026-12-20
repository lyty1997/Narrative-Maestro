/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：展示实际要丢弃的正文与版本，分别提示未确定的命令和未核实的读取。
 */

"use client";

import * as React from "react";
import { basisLabel, draftOriginNote } from "./draft-conflict.ts";
import { EditorDialog, EditorCommandError } from "./editor-dialog.tsx";
import type { BoundDiscard } from "./use-discard.ts";
import styles from "./editor-dialog.module.css";

function Content({ label, text }: Readonly<{ label: string; text: string }>): React.ReactElement {
  return (
    <section className={styles["copy"]}>
      <h3>{label}</h3>
      <pre tabIndex={0}>{text === "" ? "（空内容）" : text}</pre>
    </section>
  );
}

export function DiscardDialog({ controller, state }: Readonly<BoundDiscard>): React.ReactNode {
  switch (state.kind) {
    case "confirming": {
      if (!controller.active(state)) return null;
      const { seen, modified, undo } = state.proposal;
      const { draft, baseline } = seen;
      const working = seen.local?.working;
      const warning = draftOriginNote(seen);
      return (
        <EditorDialog
          title={undo ? "撤销这次采纳？" : "确认丢弃草稿？"}
          cancelLabel={undo ? "保留工作稿" : "取消丢弃"}
          active={() => controller.active(state)}
          cancel={() => {
            controller.cancel(state);
          }}
          action={
            <button type="button" className={styles["danger"]} onClick={() => void controller.confirm(state)}>
              {undo ? "确认撤销" : "确认丢弃"}
            </button>
          }
        >
          {undo ? (
            <>
              <p>
                采纳前没有单独的工作稿。确认后将移除下方这份工作稿并退出编辑，
                {seen.published === null ? "回到空白章节。" : "保留原来的正式版。"}
              </p>
              {draft.has_unpublished_draft ? (
                <Content label="即将移除的工作稿" text={draft.draft_content_temp} />
              ) : null}
            </>
          ) : (
            <>
              <p>将放弃下列修改并退出编辑。不会先上传本页修改。正式版和最近的本机发布备份会保留。</p>
              <p className={styles["basis"]}>当前版本 · {basisLabel(baseline)}</p>
              {modified !== null && modified !== working?.content ? (
                <Content label="本页修改" text={modified} />
              ) : null}
              {working ? (
                <>
                  <Content label="本机工作稿" text={working.content} />
                  <p className={styles["basis"]}>{basisLabel(working)}</p>
                </>
              ) : null}
              {draft.has_unpublished_draft ? (
                <>
                  <Content label="云端草稿" text={draft.draft_content_temp} />
                  <p className={styles["basis"]}>
                    {draft.draft_base_chapter_revision === null
                      ? "云端草稿的原始依据未知。"
                      : (warning ? warning + "原始依据 · " : "与当前版本一致 · ") +
                        basisLabel({
                          chapter_revision: draft.draft_base_chapter_revision,
                          base_git_ref: draft.draft_base_git_ref,
                          draft_revision: draft.draft_revision
                        })}
                  </p>
                </>
              ) : (
                <p>云端当前没有草稿。仍会核对草稿版本。</p>
              )}
              <p className={styles["warning"]}>丢弃后无法从这里撤销。</p>
            </>
          )}
        </EditorDialog>
      );
    }
    case "sending":
      return <p role="status">正在提交丢弃请求…</p>;
    case "checking":
      return <p role="status">正在核对云端草稿和本机工作稿…</p>;
    case "succeeded":
      return <Discarded discarded={state.discarded} undo={state.undo === true} />;
    case "unknown":
    case "read_failed":
    case "failed":
      return (
        <div role="alert" className={styles["notice"]}>
          <p>
            {state.kind === "unknown"
              ? "丢弃结果未知，继续核对只会使用原请求。"
              : state.kind === "read_failed"
                ? "已收到成功回执，仍需重读确认云端草稿。"
                : "未完成丢弃，请核对最新版本和本机工作稿。"}
          </p>
          <p>尚未清理本机工作稿。</p>
          <EditorCommandError error={state.error} />
          {state.kind === "failed" && state.readError !== undefined ? (
            <EditorCommandError error={state.readError} />
          ) : null}
          {state.kind === "unknown" ? (
            <button type="button" onClick={() => void controller.reconcile(state)}>
              继续核对丢弃结果
            </button>
          ) : null}
          {state.kind === "read_failed" ? (
            <button type="button" onClick={() => void controller.recheck(state)}>
              重新读取草稿
            </button>
          ) : null}
        </div>
      );
    case "idle":
    case "stopped":
      return null;
  }
}

export function Discarded({
  discarded,
  undo
}: Readonly<{ discarded: boolean; undo?: boolean }>): React.ReactElement {
  if (undo) return <p role="status">已撤销这次采纳。章节已恢复到采纳前的状态。</p>;
  return <p role="status">{discarded ? "已丢弃草稿。" : "已确认云端无稿。"}最近的本机发布备份已保留。</p>;
}
