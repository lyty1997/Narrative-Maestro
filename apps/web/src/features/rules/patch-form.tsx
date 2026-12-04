"use client";

/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：渲染 Rule 字段修改和未知结果的显式复核入口。
 */
import * as React from "react";
import { stringifyJsonData } from "@narrative-maestro/shared";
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
  const update = (patch: Partial<RulePatchForm>): void => {
    controller.setForm({ ...form, ...patch });
  };
  let valid = false;
  let validationError: RulePatchInputError | null = null;
  if (state.kind === "editing") {
    try {
      rulePatchBodyFromForm(state.base, state.original, state.form);
      valid = true;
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
        if (editable && valid) void controller.submit();
      }}
    >
      <fieldset disabled={!editable}>
        <label htmlFor={`${id}-outline`}>本章细纲</label>
        <textarea
          id={`${id}-outline`}
          value={form.detailed_outline}
          onChange={(event) => {
            update({ detailed_outline: event.currentTarget.value });
          }}
        />
        <label htmlFor={`${id}-constraints`}>写作约束 JSON</label>
        <textarea
          id={`${id}-constraints`}
          value={form.writing_constraints}
          onChange={(event) => {
            update({ writing_constraints: event.currentTarget.value });
          }}
        />
        <label htmlFor={`${id}-hook`}>钩子设计 JSON</label>
        <textarea
          id={`${id}-hook`}
          value={form.hook_design}
          onChange={(event) => {
            update({ hook_design: event.currentTarget.value });
          }}
        />
      </fieldset>
      {errorMessage === null ? null : <p role="alert">{errorMessage}</p>}
      {state.kind === "conflict" ? <p role="alert">规则已发生版本冲突，请先查看服务端版本。</p> : null}
      {state.kind === "outcome_unknown" ? (
        <>
          <p>更新结果尚未确认；不会自动重发。</p>
          {state.current === null ? (
            <>
              <p role="alert">{presentApiError(state.readError).message}</p>
              <button
                type="button"
                disabled={disabled}
                onClick={() => {
                  if (!disabled) void controller.checkAgain();
                }}
              >
                重新读取
              </button>
            </>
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
        </>
      ) : (
        <button type="submit" disabled={!editable || !valid}>
          {state.kind === "submitting" ? "正在保存…" : "保存"}
        </button>
      )}
      {state.kind === "succeeded" && state.refreshError !== null ? (
        <p role="alert">规则已保存，但列表刷新失败。</p>
      ) : null}
    </form>
  );
}
