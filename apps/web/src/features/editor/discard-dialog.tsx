/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：展示实际要丢弃的正文与版本，分别提示未确定的命令和未核实的读取。
 */

"use client";

import * as React from "react";
import { basisLabel, draftOriginNote } from "./draft-conflict.ts";
import { EditorDialog, EditorCommandError } from "./editor-dialog.tsx";
import { undoNotice } from "./discard.ts";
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
  const { undo } = state;
  const action = undo ? "撤销" : "丢弃";
  switch (state.kind) {
    case "confirming": {
      if (!controller.active(state)) return null;
      const { seen, modified } = state.proposal;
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
              <p>将丢弃下列草稿并退出编辑。本页的修改不会保存。正式版和它的本机备份不受影响。</p>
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
                  <Content label="已保存的草稿" text={draft.draft_content_temp} />
                  <p className={styles["basis"]}>
                    {draft.draft_base_chapter_revision === null
                      ? "无法确定已保存的草稿是从哪一版开始写的。"
                      : (warning ? warning + "起始版本 · " : "与当前版本一致 · ") +
                        basisLabel({
                          chapter_revision: draft.draft_base_chapter_revision,
                          base_git_ref: draft.draft_base_git_ref,
                          draft_revision: draft.draft_revision
                        })}
                  </p>
                </>
              ) : (
                <p>当前没有草稿。</p>
              )}
              {baseline.base_git_ref || draft.draft_base_git_ref || working?.base_git_ref ? (
                <details className={styles["copy"]}>
                  <summary>查看对应的正式版编号</summary>
                  {baseline.base_git_ref ? (
                    <p>
                      当前正式版 <code>{baseline.base_git_ref}</code>
                    </p>
                  ) : null}
                  {working?.base_git_ref ? (
                    <p>
                      本机工作稿开始时 <code>{working.base_git_ref}</code>
                    </p>
                  ) : null}
                  {draft.draft_base_git_ref ? (
                    <p>
                      这份草稿写作时 <code>{draft.draft_base_git_ref}</code>
                    </p>
                  ) : null}
                </details>
              ) : null}
              <p className={styles["warning"]}>丢弃后无法从这里撤销。</p>
            </>
          )}
        </EditorDialog>
      );
    }
    case "sending":
      return <p role="status">正在{action}…</p>;
    case "checking":
      return <p role="status">正在核对已保存的草稿和本机工作稿…</p>;
    case "succeeded":
      return <Discarded discarded={state.discarded} undo={state.undo === true} />;
    case "unknown":
    case "read_failed":
    case "failed":
      return (
        <div role="alert" className={styles["notice"]}>
          <p>
            {state.kind === "unknown"
              ? action + "是否成功还不确定，可以继续查看这次的结果。"
              : state.kind === "read_failed"
                ? undo
                  ? "撤销已处理，还需确认原稿是否恢复。"
                  : "丢弃已处理，还需确认有没有新草稿。"
                : (undoNotice(state, state.error) ?? "未完成丢弃，请核对最新版本和本机工作稿。")}
          </p>
          <p>本机工作稿仍然保留。</p>
          <EditorCommandError error={state.error} />
          {state.kind === "failed" && state.readError !== undefined ? (
            <EditorCommandError error={state.readError} />
          ) : null}
          {state.kind === "unknown" ? (
            <button type="button" onClick={() => void controller.reconcile(state)}>
              继续核对{action}结果
            </button>
          ) : null}
          {state.kind === "read_failed" ? (
            <button type="button" onClick={() => void controller.recheck(state)}>
              重新查看草稿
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
  return <p role="status">{discarded ? "已丢弃草稿。" : "作品中已没有草稿。"}正式版的本机备份不受影响。</p>;
}
