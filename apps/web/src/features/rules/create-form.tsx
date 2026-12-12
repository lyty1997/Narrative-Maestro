"use client";

/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：渲染 Rule 创建输入、章节冲突和未知结果继续确认。
 */
import * as React from "react";

import { presentApiError } from "../../api/errors.ts";
import {
  RuleCreateInputError,
  ruleCreateBodyFromForm,
  type RuleCreateController,
  type RuleCreateForm
} from "./create-controller.ts";

export function RuleCreateFormView({
  controller
}: {
  readonly controller: RuleCreateController;
}): React.ReactElement {
  const state = React.useSyncExternalStore(
    controller.subscribe,
    controller.getSnapshot,
    controller.getSnapshot
  );
  const id = React.useId();
  const form = state.form;
  const editable = state.kind === "editing";
  const update = (patch: Partial<RuleCreateForm>): void => {
    controller.setForm({ ...form, ...patch });
  };
  let valid = false;
  let validationError: RuleCreateInputError | null = null;
  if (editable) {
    try {
      ruleCreateBodyFromForm(form);
      valid = true;
    } catch (error: unknown) {
      if (error instanceof RuleCreateInputError) validationError = error;
    }
  }
  const error = state.kind === "editing" || state.kind === "settlement_pending" ? state.error : null;
  const submittedError =
    error instanceof RuleCreateInputError
      ? error.message
      : error === null
        ? null
        : presentApiError(error).message;
  const showValidation =
    form.chapter_number !== "" ||
    form.volume_id !== "" ||
    form.writing_constraints !== "{}" ||
    form.hook_design !== "{}";
  const errorMessage = submittedError ?? (showValidation ? (validationError?.message ?? null) : null);
  return (
    <form
      aria-label="创建章节规则"
      noValidate
      onSubmit={(event) => {
        event.preventDefault();
        if (editable && valid) void controller.submit();
      }}
    >
      <fieldset disabled={!editable}>
        <label htmlFor={`${id}-chapter`}>章节号</label>
        <input
          id={`${id}-chapter`}
          name="chapter_number"
          inputMode="numeric"
          value={form.chapter_number}
          onChange={(event) => {
            update({ chapter_number: event.currentTarget.value });
          }}
        />
        <label htmlFor={`${id}-volume`}>卷 ID（留空使用默认卷）</label>
        <input
          id={`${id}-volume`}
          name="volume_id"
          value={form.volume_id}
          onChange={(event) => {
            update({ volume_id: event.currentTarget.value });
          }}
        />
        <label htmlFor={`${id}-outline`}>本章细纲</label>
        <textarea
          id={`${id}-outline`}
          name="detailed_outline"
          value={form.detailed_outline}
          onChange={(event) => {
            update({ detailed_outline: event.currentTarget.value });
          }}
        />
        <label htmlFor={`${id}-constraints`}>写作约束 JSON</label>
        <textarea
          id={`${id}-constraints`}
          name="writing_constraints"
          value={form.writing_constraints}
          onChange={(event) => {
            update({ writing_constraints: event.currentTarget.value });
          }}
        />
        <label htmlFor={`${id}-hook`}>钩子设计 JSON</label>
        <textarea
          id={`${id}-hook`}
          name="hook_design"
          value={form.hook_design}
          onChange={(event) => {
            update({ hook_design: event.currentTarget.value });
          }}
        />
      </fieldset>
      {errorMessage === null ? null : <p role="alert">{errorMessage}</p>}
      {state.kind === "editing" && state.conflictRule !== null ? (
        <p>
          此章节已有规则：第 {state.conflictRule.chapter_number} 章，卷 {state.conflictRule.volume_id}。
        </p>
      ) : null}
      {state.kind === "editing" && state.conflictRefreshError !== null ? (
        <>
          <p role="alert">章节冲突，已有规则读取失败。</p>
          <button type="button" onClick={() => void controller.retryConflictRead()}>
            重新读取此章规则
          </button>
        </>
      ) : null}
      {state.kind === "settlement_pending" ? (
        <>
          <p>尚未确认创建结果；继续确认将复用原请求。</p>
          <button
            type="button"
            onClick={() => {
              void controller.continueCreate();
            }}
          >
            继续确认
          </button>
        </>
      ) : (
        <button type="submit" disabled={!editable || !valid}>
          {state.kind === "submitting"
            ? state.readingConflict
              ? "正在读取此章规则…"
              : "正在创建…"
            : state.kind === "succeeded"
              ? "已创建"
              : "创建规则"}
        </button>
      )}
      {state.kind === "succeeded" && state.writerUnavailable ? <p>细纲为空，暂不能用于 Writer。</p> : null}
      {state.kind === "succeeded" && state.refreshError !== null ? (
        <p role="alert">规则已创建，但列表刷新失败。</p>
      ) : null}
    </form>
  );
}
