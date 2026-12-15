/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：在本次规则编辑期保留未提交输入，冲突与未决写入交还同一规则控制器。
 */

"use client";
import * as React from "react";
import { type RuleResource } from "@narrative-maestro/shared";
import { ApiError } from "../../api/client.ts";
import { presentApiError } from "../../api/errors.ts";
import { equalOperationJson } from "../../api/operation-utils.ts";
import type { EditorSidebarProps } from "../editor/editor-sidebar.ts";
import { useOutlineTree } from "../outline/use-outline-tree.ts";
import { RuleConflictView } from "../rules/conflict-view.tsx";
import type { RuleSelectionSession, RuleSelectionSnapshot } from "../rules/selection-session.ts";
import { intentFields, validateIntents, type IntentInput } from "./intent-fields.ts";
import { IntentRows } from "./intent-rows.tsx";
import styles from "./intent-sidebar.module.css";

interface IntentFormProps {
  readonly access: EditorSidebarProps;
  readonly session: RuleSelectionSession;
  readonly state: RuleSelectionSnapshot;
  readonly base: Readonly<RuleResource>;
  readonly enabled: boolean;
  readonly visible: boolean;
  readonly pending: (value: boolean) => void;
  readonly saved: (result: Readonly<{ revision: number; unchanged: boolean }>) => void;
}

export function IntentForm({
  access,
  session,
  state,
  base,
  enabled,
  visible,
  pending,
  saved
}: IntentFormProps): React.ReactElement {
  const { patch, patchController: controller } = state;
  const outline = useOutlineTree(base.project_id);
  const tree = outline.isSuccess && outline.fetchStatus === "idle" ? outline.data : undefined;
  const original = React.useMemo(() => intentFields(base), [base]);
  const [rows, setRows] = React.useState(original);
  const changed = !equalOperationJson(rows, original);
  const validation = React.useMemo(() => validateIntents(base, rows, tree), [base, rows, tree]);
  const available = enabled && visible && access.writable;
  const editable =
    enabled && visible && access.inputAllowed && !state.patchBlocked && patch.kind === "editing";
  const live = React.useRef<readonly IntentInput[] | null>(null);
  const present = (): boolean =>
    live.current === rows && session.getSnapshot() === state && !access.signal.aborted;
  const active = (): boolean => available && present() && access.canWrite();

  React.useLayoutEffect(() => {
    live.current = enabled && visible ? rows : null;
    return () => {
      live.current = null;
    };
  }, [rows, enabled, visible]);
  React.useLayoutEffect(() => {
    // 正文同步或其它视图刷新列表不应重置未提交的表单。
    if (!changed && state.authorityChanged && session.isClean()) session.reloadAuthoritative();
    pending(changed || !session.isClean());
  }, [session, state, changed, pending]);

  function change(next: readonly IntentInput[]): void {
    if (!editable || !present() || !access.canInput() || !session.canWrite()) return;
    if (patch.error !== null) controller.setForm(patch.original);
    setRows(next);
  }
  async function settle(operation: Promise<RuleResource | undefined>): Promise<void> {
    const rule = await operation;
    if (rule && !access.signal.aborted)
      saved({ revision: rule.revision, unchanged: rule.revision === base.revision });
  }
  function submit(event: React.SyntheticEvent<HTMLFormElement>): void {
    event.preventDefault();
    if (!editable || !changed || !validation.valid || !active()) return;
    if (
      validation.removed &&
      !window.confirm(`保存将移除 ${validation.removed} 条已有创作意图。确认保存吗？`)
    )
      return;
    if (!active() || !session.canWrite()) return;
    controller.setForm(validation.form);
    void settle(controller.submit());
  }
  const failure = patch.kind === "editing" || patch.kind === "failed_closed" ? patch.error : null;
  return (
    <>
      {outline.isPending || outline.isFetching ? (
        <p role="status">{outline.fetchStatus === "paused" ? "等待联网读取大纲。" : "正在读取大纲…"}</p>
      ) : null}
      {outline.isError ? <p role="alert">{presentApiError(outline.error).message}</p> : null}
      {outline.isError ||
      (failure instanceof ApiError && failure.errorCode === "outline.not_found") ||
      (tree && !validation.valid && rows.some((v) => v.related_outline_id)) ? (
        <button type="button" disabled={outline.isFetching} onClick={() => void outline.refetch()}>
          重新读取大纲
        </button>
      ) : null}
      {state.authorityChanged && patch.kind === "editing" && state.error === null ? (
        <div className={styles["stack"]}>
          <p role="alert">规则已更新。本页仍保留第 {base.revision} 版上的修改，请先复制需要的内容。</p>
          <button
            type="button"
            disabled={!available}
            onClick={() => {
              if (active()) session.reloadAuthoritative();
            }}
          >
            放弃本地修改并加载当前规则
          </button>
        </div>
      ) : null}
      <form className={styles["stack"]} aria-label="编辑本章创作意图" noValidate onSubmit={submit}>
        <IntentRows rows={rows} outline={tree} change={change} editable={editable} />
        {changed && !validation.valid ? <p role="alert">{validation.message}</p> : null}
        {failure !== null ? <p role="alert">{presentApiError(failure).message}</p> : null}
        {patch.kind === "editing" ? (
          <div className={styles["bar"]}>
            <button
              type="submit"
              className={styles["save"]}
              disabled={!available || !editable || !changed || !validation.valid}
            >
              保存意图
            </button>
            {changed && !state.authorityChanged ? (
              <button
                type="button"
                disabled={!available || !editable}
                onClick={() => {
                  if (editable && active() && window.confirm("放弃本页未保存的创作意图修改吗？"))
                    change(original);
                }}
              >
                撤销意图修改
              </button>
            ) : null}
          </div>
        ) : null}
      </form>
      {patch.kind === "outcome_unknown" ? (
        <div className={styles["stack"]}>
          <p role="alert">意图保存结果未知。只核对规则，不会自动重发。</p>
          {patch.current ? (
            <section aria-label="服务端意图对账">
              <p>规则仍为第 {patch.current.revision} 版。请核对已保存的意图，再决定是否重试。</p>
              <ul>
                {intentFields(patch.current).map((row) => (
                  <li key={row.id}>{row.summary}</li>
                ))}
              </ul>
              <button
                type="button"
                disabled={!available || state.patchBlocked || !validation.valid}
                onClick={() => {
                  if (validation.valid && active() && session.canWrite())
                    void settle(controller.retryAfterReview());
                }}
              >
                核对后再次保存意图
              </button>
            </section>
          ) : (
            <p role="alert">{presentApiError(patch.readError).message}</p>
          )}
          <button
            type="button"
            disabled={!access.writable}
            onClick={() => {
              if (visible && !access.signal.aborted && access.canWrite() && session.getSnapshot() === state)
                void settle(controller.checkAgain());
            }}
          >
            重新核对意图
          </button>
        </div>
      ) : null}
      {patch.kind === "failed_closed" ? (
        <p role="alert">无法核实本章规则，已停止保存。请复制输入并重新进入编辑。</p>
      ) : null}
      {patch.kind === "succeeded" ? (
        <p role="alert">保存已获确认，尚未核实规则列表。请重新读取规则。</p>
      ) : null}
      {visible ? <RuleConflictView controller={state.conflictController} allowLoad={available} /> : null}
    </>
  );
}
