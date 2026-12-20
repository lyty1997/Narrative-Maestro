"use client";

/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：渲染 Rule 字段修改和未知结果的显式复核入口。
 */
import * as React from "react";
import { useFormHistory } from "../workspace/use-edit-history.tsx";
import { AuthorIntentListSchema, stringifyJsonData, type RulePatchRequest } from "@narrative-maestro/shared";
import { presentApiError } from "../../api/errors.ts";
import type { RulePatchController } from "./patch-controller.ts";
import { RulePatchInputError, rulePatchBodyFromForm, type RulePatchForm } from "./patch-draft.ts";

export function RulePatchFormView({
  controller,
  disabled = false
}: Readonly<{ controller: RulePatchController; disabled?: boolean }>): React.ReactElement {
  const state = React.useSyncExternalStore(
    controller.subscribe,
    controller.getSnapshot,
    controller.getSnapshot
  );
  const id = React.useId();
  const editable = state.kind === "editing" && !disabled;
  const form = state.kind === "editing" ? state.form : state.attempt.form;
  const { update, bind, controls } = useFormHistory<RulePatchForm>(controller, form, editable);
  const intents = state.kind === "editing" ? state.base.hook_design["author_intents"] : undefined;
  let body: RulePatchRequest | undefined;
  let validationError: RulePatchInputError | null = null;
  if (state.kind === "editing") {
    try {
      body = rulePatchBodyFromForm(state.base, state.original, state.form);
    } catch (error: unknown) {
      if (error instanceof RulePatchInputError) validationError = error;
    }
  }
  const error = state.kind === "editing" || state.kind === "failed_closed" ? state.error : null;
  const errorMessage =
    error instanceof RulePatchInputError
      ? error.message
      : error === null
        ? (validationError?.message ?? null)
        : presentApiError(error).message;
  return (
    <form
      aria-label="编辑章节规则"
      noValidate
      onSubmit={(event) => {
        event.preventDefault();
        if (!editable || !body || controller.getSnapshot() !== state) return;
        const next = body.hook_design?.["author_intents"];
        if (intents !== undefined && next !== undefined) {
          // 条数相同也可能整批换掉意图。只比较 ID，不在确认框暴露正文。
          const kept = new Set(AuthorIntentListSchema.parse(next).map(({ id }) => id.toLowerCase()));
          const removed = AuthorIntentListSchema.parse(intents).filter(
            ({ id }) => !kept.has(id.toLowerCase())
          );
          if (removed.length && !window.confirm(`保存将移除 ${removed.length} 条已有创作意图。确认保存吗？`))
            return;
        }
        void controller.submit();
      }}
    >
      <fieldset disabled={!editable} {...bind}>
        {controls}
        <label htmlFor={`${id}-outline`}>本章细纲</label>
        <textarea
          placeholder="例如，售票员遇见年轻时的自己。结尾让她发现两张同号车票。"
          id={`${id}-outline`}
          value={form.detailed_outline}
          onChange={(event) => {
            update({ detailed_outline: event.currentTarget.value });
          }}
        />
        <details>
          <summary>更多设置（可选）</summary>
          <div>
            <label htmlFor={`${id}-constraints`}>写作约束 JSON</label>
            <textarea
              id={`${id}-constraints`}
              value={form.writing_constraints}
              onChange={(event) => {
                update({ writing_constraints: event.currentTarget.value });
              }}
            />
            <label htmlFor={`${id}-hook`}>钩子设计 JSON</label>
            {intents !== undefined ? (
              <small id={`${id}-intent-hint`}>
                省略 author_intents 会保留已有创作意图。要清空意图，请将该字段设为 []。
              </small>
            ) : null}
            <textarea
              id={`${id}-hook`}
              aria-describedby={intents === undefined ? undefined : `${id}-intent-hint`}
              value={form.hook_design}
              onChange={(event) => {
                update({ hook_design: event.currentTarget.value });
              }}
            />
          </div>
        </details>
      </fieldset>
      {errorMessage === null ? null : <p role="alert">{errorMessage}</p>}
      {state.kind === "conflict" ? <p role="alert">规则已发生版本冲突，请先查看服务端版本。</p> : null}
      {state.kind === "outcome_unknown" ? (
        <>
          <p>更新结果尚未确认；不会自动重发。</p>
          {state.current === null ? (
            <p role="alert">{presentApiError(state.readError).message}</p>
          ) : (
            <>
              <section aria-label="服务端对账结果">
                <p>服务端 revision：{state.current.revision}；版本尚未推进。</p>
                <p>细纲：</p>
                <pre>{state.current.detailed_outline}</pre>
                <p>写作约束：</p>
                <pre>{stringifyJsonData(state.current.writing_constraints)}</pre>
                <p>钩子：</p>
                <pre>{stringifyJsonData(state.current.hook_design)}</pre>
              </section>
              <button
                type="button"
                disabled={disabled}
                onClick={() => {
                  if (!disabled) void controller.retryAfterReview();
                }}
              >
                确认后再次保存
              </button>
            </>
          )}
          <button type="button" onClick={() => void controller.checkAgain()}>
            重新读取
          </button>
        </>
      ) : (
        <button type="submit" disabled={!editable || !body}>
          {state.kind === "submitting" ? "正在保存…" : "保存"}
        </button>
      )}
      {state.kind === "succeeded" && state.refreshError !== null ? (
        <p role="alert">规则已保存，但列表刷新失败。</p>
      ) : null}
    </form>
  );
}
