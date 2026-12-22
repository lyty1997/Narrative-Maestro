"use client";

/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：渲染大纲根节点与活动父节点的创建表单及未知结果继续确认入口。
 */

import type { OutlineNodeResource } from "@narrative-maestro/shared";
import * as React from "react";
import { useFormHistory } from "../workspace/use-edit-history.tsx";
import { sourceEdit, textareaText } from "../workspace/textarea.ts";

import { presentApiError } from "../../api/errors.ts";
import {
  OutlineCreateInputError,
  outlineCreateBodyFromForm,
  type OutlineCreateController,
  type OutlineCreateForm
} from "./create-controller.ts";

export interface OutlineCreateFormProps {
  readonly controller: OutlineCreateController;
  readonly parents: readonly Pick<OutlineNodeResource, "id" | "title">[];
  readonly treeReady?: boolean;
}

export function OutlineCreateFormView({
  controller,
  parents,
  treeReady = true
}: OutlineCreateFormProps): React.ReactElement {
  const state = React.useSyncExternalStore(
    controller.subscribe,
    controller.getSnapshot,
    controller.getSnapshot
  );
  const id = React.useId();
  const form = state.form;
  const editable = state.kind === "editing";
  const parentAvailable = form.parent_id === null || parents.some((parent) => parent.id === form.parent_id);
  const { update, bind, controls } = useFormHistory<OutlineCreateForm>(controller, form, editable);
  let valid = false;
  let validationError: OutlineCreateInputError | null = null;
  if (editable) {
    try {
      outlineCreateBodyFromForm(form);
      valid = true;
    } catch (error: unknown) {
      if (error instanceof OutlineCreateInputError) validationError = error;
    }
  }
  const error = state.kind === "editing" || state.kind === "settlement_pending" ? state.error : null;
  const submittedError =
    error instanceof OutlineCreateInputError
      ? error.message
      : error === null
        ? null
        : presentApiError(error).message;
  const showValidation = form.title.trim() !== "" || form.metadata !== "{}" || form.order_index !== "";
  const errorMessage =
    !parentAvailable && editable
      ? "选中的上级段落已不在大纲中，请重新选择。"
      : (submittedError ?? (showValidation ? (validationError?.message ?? null) : null));
  return (
    <form
      aria-label="创建大纲段落"
      noValidate
      onSubmit={(event) => {
        event.preventDefault();
        if (editable && valid && parentAvailable && treeReady) void controller.submit();
      }}
    >
      <fieldset disabled={!editable} {...bind}>
        {controls}
        {parents.length > 0 || form.parent_id !== null ? (
          <>
            <label htmlFor={`${id}-parent`}>上级段落</label>
            <select
              id={`${id}-parent`}
              name="parent_id"
              value={form.parent_id ?? ""}
              onChange={(event) => {
                update({ parent_id: event.currentTarget.value || null });
              }}
            >
              <option value="">独立的故事段落</option>
              {!parentAvailable ? (
                <option value={form.parent_id} disabled>
                  原来的上级段落已删除
                </option>
              ) : null}
              {parents.map((parent) => (
                <option key={parent.id} value={parent.id}>
                  {parent.title}
                </option>
              ))}
            </select>
          </>
        ) : null}
        <label htmlFor={`${id}-title`}>标题</label>
        <input
          id={`${id}-title`}
          name="title"
          placeholder="例如，末班车多停了一站"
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
            update({ body: sourceEdit(form.body, event.currentTarget.value) });
          }}
        />
        <details>
          <summary>更多设置（可选）</summary>
          <div>
            <label htmlFor={`${id}-type`}>段落类型</label>
            <select
              id={`${id}-type`}
              name="node_type"
              value={form.node_type}
              onChange={(event) => {
                update({ node_type: event.currentTarget.value });
              }}
            >
              <option value="act">一幕故事</option>
              <option value="scene">一场戏</option>
              <option value="chapter">一章</option>
            </select>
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
            <small>留空放在最后。同一层里，数字越小越靠前。</small>
          </div>
        </details>
      </fieldset>
      {errorMessage !== null ? <p role="alert">{errorMessage}</p> : null}
      {state.kind === "editing" && state.refreshError != null ? (
        <p role="alert">暂时看不到更新后的大纲，请重新加载。</p>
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
        <button type="submit" disabled={!editable || !valid || !parentAvailable || !treeReady}>
          {state.kind === "submitting" ? "正在创建…" : state.kind === "succeeded" ? "已创建" : "添加段落"}
        </button>
      )}
      {state.kind === "succeeded" && state.refreshError !== null ? (
        <p role="alert">段落已添加，暂时看不到更新后的大纲。</p>
      ) : null}
    </form>
  );
}
