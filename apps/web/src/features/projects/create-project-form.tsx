"use client";

/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：渲染 M1 四字段 Project create 表单及 same-key 继续创建交互。
 */

import {
  GuidanceLevelSchema,
  TemplateIdSchema,
  type GuidanceLevel,
  type TemplateId
} from "@narrative-maestro/shared";
import * as React from "react";
import { useId, type SubmitEvent } from "react";

import { presentApiError } from "../../api/errors.ts";
import { ErrorReferences } from "../../ui/app-error-state.tsx";
import { ProjectCreateFormSchema } from "./api.ts";
import {
  ProjectCreateInputError,
  type ProjectCreateController,
  type ProjectCreateSettlementReason,
  type ProjectCreateState
} from "./use-project-create.ts";
import styles from "./create-project-form.module.css";

const TEMPLATE_LABELS = {
  xuanhuan: "玄幻",
  xianxia: "仙侠",
  urban: "都市",
  historical_transmigration: "历史穿越",
  modern_romance: "现代言情"
} as const satisfies Readonly<Record<TemplateId, string>>;

const GUIDANCE_LABELS = {
  guided: "引导式",
  balanced: "平衡",
  autonomous: "自主式"
} as const satisfies Readonly<Record<GuidanceLevel, string>>;

function invoke(operation: () => Promise<unknown>): void {
  void operation();
}

function isFormLocked(state: ProjectCreateState): boolean {
  return state.kind === "submitting" || state.kind === "settlement_pending" || state.kind === "succeeded";
}

function settlementMessage(reason: ProjectCreateSettlementReason): string {
  switch (reason) {
    case "processing":
      return "这本书还在创建中，稍后点「继续创建」查看结果。";
    case "retryable_gitea":
      return "暂时无法保存新作品。稍后点「继续创建」，不会重复建书。";
    case "network_unknown":
      return "还不确定这本书是否建好。点「继续创建」查看结果，无需重新填写。";
    default: {
      const exhaustive: never = reason;
      return exhaustive;
    }
  }
}

function stateError(state: ProjectCreateState): unknown {
  switch (state.kind) {
    case "editing":
      return state.error;
    case "settlement_pending":
    case "known_failure":
    case "failed":
      return state.error;
    case "succeeded":
      return state.refreshError;
    case "submitting":
      return null;
    default: {
      const exhaustive: never = state;
      return exhaustive;
    }
  }
}

export function CreateProjectForm({
  controller
}: Readonly<{ controller: ProjectCreateController }>): React.ReactNode {
  const id = useId();
  const { state } = controller;
  const locked = isFormLocked(state);
  const valid = ProjectCreateFormSchema.safeParse(state.form).success;
  const error = stateError(state);
  const presentation = error === null ? null : presentApiError(error);
  const message =
    state.kind === "succeeded" && state.refreshError !== null
      ? "作品已创建。请刷新列表查看新书。"
      : error instanceof ProjectCreateInputError
        ? error.message
        : (presentation?.message ?? null);

  const submit = (event: SubmitEvent<HTMLFormElement>): void => {
    event.preventDefault();
    invoke(controller.submit);
  };

  return (
    <form className={styles["form"]} onSubmit={submit} noValidate aria-label="创建作品">
      <fieldset className={styles["fields"]} disabled={locked}>
        <label className={styles["field"]} htmlFor={`${id}-title`}>
          书名
          <input
            id={`${id}-title`}
            name="title"
            value={state.form.title}
            required
            autoComplete="off"
            onChange={(event) => {
              controller.setTitle(event.currentTarget.value);
            }}
          />
        </label>

        <label className={styles["field"]} htmlFor={`${id}-template`}>
          故事模板
          <select
            id={`${id}-template`}
            name="template_id"
            value={state.form.template_id}
            onChange={(event) => {
              controller.setTemplateId(TemplateIdSchema.parse(event.currentTarget.value));
            }}
          >
            {TemplateIdSchema.options.map((templateId) => (
              <option key={templateId} value={templateId}>
                {TEMPLATE_LABELS[templateId]}
              </option>
            ))}
          </select>
        </label>

        <label className={styles["field"]} htmlFor={`${id}-guidance`}>
          引导方式
          <select
            id={`${id}-guidance`}
            name="guidance_level"
            value={state.form.guidance_level}
            onChange={(event) => {
              controller.setGuidanceLevel(GuidanceLevelSchema.parse(event.currentTarget.value));
            }}
          >
            {GuidanceLevelSchema.options.map((guidanceLevel) => (
              <option key={guidanceLevel} value={guidanceLevel}>
                {GUIDANCE_LABELS[guidanceLevel]}
              </option>
            ))}
          </select>
        </label>

        <label className={styles["checkField"]} htmlFor={`${id}-auto-advance`}>
          <input
            id={`${id}-auto-advance`}
            name="auto_advance"
            type="checkbox"
            checked={state.form.auto_advance}
            onChange={(event) => {
              controller.setAutoAdvance(event.currentTarget.checked);
            }}
          />
          让 Director 建议下一步
        </label>
        <p className={styles["hint"]}>何时从灵感构思进入大纲规划，由你决定。</p>
      </fieldset>

      {state.kind === "settlement_pending" ? (
        <p className={styles["notice"]} role="status">
          {settlementMessage(state.reason)}
        </p>
      ) : null}

      {message === null ? null : (
        <div className={styles["error"]} role="alert">
          <span>{message}</span>
          {presentation && <ErrorReferences references={presentation.references} />}
        </div>
      )}

      {state.kind === "settlement_pending" ? (
        <button
          className={styles["primary"]}
          type="button"
          onClick={() => {
            invoke(controller.continueCreate);
          }}
        >
          继续创建
        </button>
      ) : (
        <button
          className={styles["primary"]}
          type="submit"
          disabled={!valid || state.kind === "known_failure" || locked}
        >
          {state.kind === "submitting"
            ? "正在创建…"
            : state.kind === "known_failure"
              ? "请修改后再创建"
              : state.kind === "failed"
                ? "重新创建"
                : state.kind === "succeeded"
                  ? "已创建"
                  : "创建作品"}
        </button>
      )}
    </form>
  );
}
