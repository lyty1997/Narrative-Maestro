"use client";

/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：渲染大纲字段 PATCH 与未知结果的显式复核入口。
 */

import * as React from "react";
import { useFormHistory } from "../workspace/use-edit-history.tsx";
import { sourceEdit, textareaText } from "../workspace/textarea.ts";

import { presentApiError } from "../../api/errors.ts";
import { type OutlinePatchController } from "./patch-controller.ts";
import { OutlinePatchInputError, outlinePatchBodyFromForm, type OutlinePatchForm } from "./patch-draft.ts";

export function OutlinePatchFormView({
  controller,
  disabled = false
}: Readonly<{ controller: OutlinePatchController; disabled?: boolean }>): React.ReactElement {
  const state = React.useSyncExternalStore(
    controller.subscribe,
    controller.getSnapshot,
    controller.getSnapshot
  );
  const id = React.useId();
  const editable = state.kind === "editing" && !disabled;
  const form = state.kind === "editing" ? state.form : state.attempt.form;
  const base = state.kind === "editing" ? state.base : state.attempt.base;
  const { update, bind, controls } = useFormHistory<OutlinePatchForm>(controller, form, editable);
  let valid = false;
  let validationError: OutlinePatchInputError | null = null;
  if (state.kind === "editing") {
    try {
      outlinePatchBodyFromForm(state.base, state.original, state.form);
      valid = true;
    } catch (error: unknown) {
      if (error instanceof OutlinePatchInputError) validationError = error;
    }
  }
  const error = state.kind === "editing" ? state.error : state.kind === "failed_closed" ? state.error : null;
  const errorMessage =
    error instanceof OutlinePatchInputError
      ? error.message
      : error === null
        ? (validationError?.message ?? null)
        : presentApiError(error).message;
  return (
    <form
      aria-label="编辑大纲段落"
      noValidate
      onSubmit={(event) => {
        event.preventDefault();
        if (editable && valid) void controller.submit();
      }}
    >
      <fieldset disabled={!editable} {...bind}>
        {controls}
        <label htmlFor={`${id}-title`}>标题</label>
        <input
          id={`${id}-title`}
          name="title"
          value={form.title}
          onChange={(event) => {
            update({ title: event.currentTarget.value });
          }}
        />
        <label htmlFor={`${id}-body`}>正文</label>
        <textarea
          placeholder="例如，末班车停在一座地图上不存在的车站。写下这段故事里发生的事。"
          id={`${id}-body`}
          name="body"
          value={textareaText(form.body)}
          onChange={(event) => {
            update({ body: sourceEdit(form.body, event.currentTarget.value, base.body) });
          }}
        />
        <details>
          <summary>更多设置（可选）</summary>
          <div>
            <label htmlFor={`${id}-order`}>排列顺序</label>
            <input
              id={`${id}-order`}
              name="order_index"
              inputMode="numeric"
              value={form.order_index}
              onChange={(event) => {
                update({ order_index: event.currentTarget.value });
              }}
            />
            <small>同一层里，数字越小越靠前。</small>
          </div>
        </details>
      </fieldset>
      {errorMessage !== null ? <p role="alert">{errorMessage}</p> : null}
      {state.kind === "conflict" ? <p role="alert">这段大纲已在另一处修改，请先对比两个版本。</p> : null}
      {state.kind === "outcome_unknown" ? (
        <>
          <p>还不能确定这次修改是否已保存。请先查看已保存的内容。</p>
          {state.current === null ? (
            <>
              <p role="alert">{presentApiError(state.readError).message}</p>
              <button type="button" onClick={() => void controller.checkAgain()}>
                刷新
              </button>
            </>
          ) : (
            <>
              <section aria-label="已保存的内容">
                <p>当前为第 {state.current.revision} 版，还没有新版本。</p>
                <p>标题：{state.current.title}</p>
                <p>排列顺序：{state.current.order_index}</p>
                <p>正文：</p>
                <pre style={{ maxHeight: "12rem", overflow: "auto", whiteSpace: "pre-wrap" }}>
                  {state.current.body}
                </pre>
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
        </>
      ) : (
        <button type="submit" disabled={!editable || !valid}>
          {state.kind === "submitting" ? "正在保存…" : "保存"}
        </button>
      )}
      {state.kind === "succeeded" && state.refreshError !== null ? (
        <p role="alert">段落已保存，暂时看不到更新后的大纲。</p>
      ) : null}
      {state.kind === "failed_closed" && state.refreshError != null ? (
        <p role="alert">暂时看不到更新后的大纲，请重新加载。</p>
      ) : null}
    </form>
  );
}
