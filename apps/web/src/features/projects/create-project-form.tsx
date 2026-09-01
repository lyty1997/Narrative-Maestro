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
      return "相同创建操作仍在服务端处理中；继续时会复用原操作身份。";
    case "retryable_gitea":
      return "版本存储服务暂不可用；继续时会复用原操作身份，不会创建第二个逻辑项目。";
    case "network_unknown":
      return "尚未确认创建结果；继续时会复用原操作身份与原表单内容。";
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
      ? "项目已创建，但项目列表刷新失败；已确认的项目 ID 仍可用于后续精确导航。"
      : error instanceof ProjectCreateInputError
        ? error.message
        : (presentation?.message ?? null);

  const submit = (event: SubmitEvent<HTMLFormElement>): void => {
    event.preventDefault();
    invoke(controller.submit);
  };

  return (
    <form className={styles["form"]} onSubmit={submit} noValidate aria-label="创建项目">
      <fieldset className={styles["fields"]} disabled={locked}>
        <label className={styles["field"]} htmlFor={`${id}-title`}>
          项目标题
          <input
            id={`${id}-title`}
            name="title"
            value={state.form.title}
            required
            maxLength={80}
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
          引导档位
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
          启用自动流程建议
        </label>
        <p className={styles["hint"]}>该开关不会跳过作者确认，也不会在本地推进项目阶段。</p>
      </fieldset>

      {state.kind === "settlement_pending" ? (
        <p className={styles["notice"]} role="status">
          {settlementMessage(state.reason)}
        </p>
      ) : null}

      {message === null ? null : (
        <div className={styles["error"]} role="alert">
          <span>{message}</span>
          {presentation?.kind === "api_error" ? <code>{presentation.errorCode}</code> : null}
          {presentation?.kind === "api_error" ? (
            <dl className={styles["references"]}>
              {presentation.references.map((reference) => (
                <div key={reference.kind}>
                  <dt>{reference.label}</dt>
                  <dd>{reference.shortId}</dd>
                </div>
              ))}
            </dl>
          ) : null}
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
                  : "创建项目"}
        </button>
      )}
    </form>
  );
}
