"use client";

/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：渲染 Rule 创建输入、章节冲突和未知结果继续确认。
 */
import * as React from "react";
import { VolumePicker, volumeLabel, type VolumeList } from "../chapters/volume-picker.tsx";
import { PlanFields } from "./plan-fields.tsx";
import { useFormHistory } from "../workspace/use-edit-history.tsx";
import { sourceEdit, textareaText } from "../workspace/textarea.ts";

import { presentApiError } from "../../api/errors.ts";
import {
  RuleCreateInputError,
  ruleCreateBodyFromForm,
  type RuleCreateController,
  type RuleCreateForm
} from "./create-controller.ts";

export function RuleCreateFormView({
  controller,
  volumes
}: {
  readonly volumes?: VolumeList | null | undefined;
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
  const { update, bind, controls } = useFormHistory<RuleCreateForm>(controller, form, editable);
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
      aria-label="创建章节安排"
      noValidate
      onSubmit={(event) => {
        event.preventDefault();
        if (editable && valid) void controller.submit();
      }}
    >
      <fieldset disabled={!editable} {...bind}>
        {controls}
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
        <label htmlFor={`${id}-outline`}>本章细纲</label>
        <textarea
          placeholder="例如，售票员遇见年轻时的自己。结尾让她发现两张同号车票。"
          id={`${id}-outline`}
          name="detailed_outline"
          value={textareaText(form.detailed_outline)}
          onChange={(event) => {
            update({ detailed_outline: sourceEdit(form.detailed_outline, event.currentTarget.value) });
          }}
        />
        <details>
          <summary>更多设置（可选）</summary>
          <div>
            <VolumePicker
              mode="create"
              volumes={volumes}
              value={form.volume_id}
              change={(value) => {
                update({ volume_id: value });
              }}
            />
            <PlanFields form={form} update={update} />
          </div>
        </details>
      </fieldset>
      {errorMessage !== null && !(state.kind === "editing" && state.conflictRule) ? (
        <p role="alert">{errorMessage}</p>
      ) : null}
      {state.kind === "editing" && state.conflictRule !== null ? (
        <div>
          <p>第 {state.conflictRule.chapter_number} 章已有安排，请在安排列表中打开这一章。</p>
          <p>{volumeLabel(volumes, state.conflictRule.volume_id)}</p>
        </div>
      ) : null}
      {state.kind === "editing" && state.conflictRefreshError !== null ? (
        <>
          <p role="alert">暂时无法读取这章已有的安排。</p>
          <button type="button" onClick={() => void controller.retryConflictRead()}>
            重新加载这份安排
          </button>
        </>
      ) : null}
      {state.kind === "settlement_pending" ? (
        <>
          <p>可能已经创建成功。点“查看创建结果”即可确认，填写的内容会保留。</p>
          <button
            type="button"
            onClick={() => {
              void controller.continueCreate();
            }}
          >
            查看创建结果
          </button>
        </>
      ) : (
        <button type="submit" disabled={!editable || !valid}>
          {state.kind === "submitting"
            ? state.readingConflict
              ? "正在查找已有安排…"
              : "正在创建…"
            : state.kind === "succeeded"
              ? "已创建"
              : "创建安排"}
        </button>
      )}
      {state.kind === "succeeded" && state.writerUnavailable ? (
        <p>还没有填写本章细纲，补充后就能生成正文。</p>
      ) : null}
      {state.kind === "succeeded" && state.refreshError !== null ? (
        <p role="alert">安排已创建，暂时看不到更新后的列表。</p>
      ) : null}
    </form>
  );
}
