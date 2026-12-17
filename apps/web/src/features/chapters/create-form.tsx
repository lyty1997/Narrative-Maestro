"use client";

/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：渲染章节创建输入、可选规则断言与未知结果恢复。
 */

import * as React from "react";

import { missingProjectError, presentApiError } from "../../api/errors.ts";
import { ErrorReferences } from "../../ui/app-error-state.tsx";
import { useRuleList } from "../rules/use-rule-list.ts";
import { ChapterCreateBodySchema } from "./create-api.ts";
import {
  ChapterCreateInputError,
  chapterCreateNumber,
  type ChapterCreateController,
  type ChapterCreateForm,
  type ReadChapterRules
} from "./create-controller.ts";
import { useMissingChapterProject } from "./use-chapter-list.ts";
import styles from "./create-form.module.css";

interface RuleReader {
  readonly projectId: string;
  readonly chapterNumber: number;
  readonly read: ReadChapterRules;
}

function ChapterRuleSelector({
  projectId,
  chapterNumber,
  selectedId,
  controller,
  register
}: Readonly<{
  projectId: string;
  chapterNumber: number;
  selectedId: string | null;
  controller: ChapterCreateController;
  register: (reader: RuleReader) => () => void;
}>): React.ReactElement {
  const query = useRuleList(projectId, { chapter_number: chapterNumber });
  const [selectionError, setSelectionError] = React.useState<string | null>(null);
  const id = React.useId();
  React.useLayoutEffect(
    () => register({ projectId, chapterNumber, read: query.readCurrentRules }),
    [register, projectId, chapterNumber, query.readCurrentRules]
  );
  // 项目缺失由查询提交时统一处理。恢复后重进同一章时，首次渲染仍可能读到上次的 404。
  const previousMissing = missingProjectError(query.error);
  const failure = query.isError && !previousMissing ? presentApiError(query.error) : null;
  const selectedVisible =
    selectedId === null || query.rules.some((rule) => rule.id.toLowerCase() === selectedId);
  return (
    <fieldset className={styles["ruleOptions"]}>
      <legend>本章安排（可选）</legend>
      <label className={styles["choice"]} htmlFor={`${id}-none`}>
        <input
          id={`${id}-none`}
          type="radio"
          name={`${id}-rule`}
          checked={selectedId === null}
          onChange={() => {
            controller.selectRule(null);
            setSelectionError(null);
          }}
        />
        暂不选择规则
      </label>
      {query.isPending || (previousMissing && query.fetchStatus !== "idle") ? <p>正在读取本章规则…</p> : null}
      {failure || (previousMissing && query.fetchStatus === "idle") ? (
        <>
          <div role="alert" className={styles["failure"]}>
            <span>
              {failure ? `本章规则读取失败。${failure.message}` : "本章规则需重新读取。"}仍可不选规则创建。
            </span>
            {failure ? <ErrorReferences references={failure.references} /> : null}
          </div>
          <button
            type="button"
            onClick={() => {
              void query.refetch();
            }}
          >
            重新读取规则
          </button>
        </>
      ) : null}
      {query.isSuccess && query.rules.length === 0 ? <p>本章暂无规则。</p> : null}
      {query.rules.map((rule, index) => (
        <React.Fragment key={rule.id}>
          <label className={styles["choice"]} htmlFor={`${id}-selected-${rule.id}`}>
            <input
              id={`${id}-selected-${rule.id}`}
              type="radio"
              name={`${id}-rule`}
              checked={selectedId === rule.id.toLowerCase()}
              disabled={query.fetchStatus !== "idle" || query.isError}
              onChange={() => {
                const current = query
                  .readCurrentRules()
                  ?.find((item) => item.id.toLowerCase() === rule.id.toLowerCase());
                if (!current) {
                  setSelectionError("规则已变化，请重新读取。");
                  return;
                }
                controller.selectRule(current.id);
                setSelectionError(null);
              }}
            />
            使用本章规则{query.rules.length > 1 ? ` · 安排 ${index + 1}` : ""}
            {rule.detailed_outline.trim() === "" ? "（细纲为空）" : ""}
          </label>
          {rule.detailed_outline.trim() ? <p className={styles["preview"]}>{rule.detailed_outline}</p> : null}
        </React.Fragment>
      ))}
      {query.hasNextPage ? (
        <button
          type="button"
          disabled={query.fetchStatus !== "idle"}
          onClick={() => {
            void query.loadMore();
          }}
        >
          查看更多同号安排
        </button>
      ) : null}
      {selectedVisible ? null : <p role="alert">所选规则已不可用，请重新选择。</p>}
      {selectionError === null ? null : <p role="alert">{selectionError}</p>}
    </fieldset>
  );
}

export function ChapterCreateFormView({
  controller
}: Readonly<{ controller: ChapterCreateController }>): React.ReactElement {
  const projectId = controller.projectId;
  const missing = useMissingChapterProject(projectId);
  const state = React.useSyncExternalStore(
    controller.subscribe,
    controller.getSnapshot,
    controller.getSnapshot
  );
  const authority = React.useRef<RuleReader | null>(null);
  const register = React.useCallback((reader: RuleReader): (() => void) => {
    authority.current = reader;
    return () => {
      if (authority.current === reader) authority.current = null;
    };
  }, []);
  const id = React.useId();
  if (missing)
    return (
      <div role="alert" className={styles["failure"]}>
        <span>{missing.message}</span>
        <ErrorReferences references={missing.references} />
      </div>
    );
  const form = state.form;
  const editable = state.kind === "editing";
  const number = chapterCreateNumber(form.chapter_number);
  const valid =
    number !== null &&
    ChapterCreateBodySchema.safeParse({
      chapter_number: number,
      title: form.title,
      volume_id: null,
      rule_id: null
    }).success;
  const update = (patch: Partial<ChapterCreateForm>): void => {
    const current = controller.getSnapshot();
    if (current.kind === "editing") controller.setForm({ ...current.form, ...patch });
  };
  // 未知结果已有明确的继续确认说明，避免通用错误文案诱导用户另起请求。
  const error = state.kind === "editing" || state.kind === "settlement_pending" ? state.error : null;
  const presentation =
    error === null || error instanceof ChapterCreateInputError ? null : presentApiError(error);
  const message = error instanceof ChapterCreateInputError ? error.message : presentation?.message;
  const validation =
    form.chapter_number !== "" && number === null
      ? "章节号必须是 1 至 100000 的整数。"
      : form.title !== "" && number !== null && !valid
        ? "请填写 1 至 120 字的章节标题。"
        : null;
  const shownMessage = editable ? (message ?? validation) : null;
  return (
    <form
      aria-label="创建章节"
      className={styles["form"]}
      noValidate
      onSubmit={(event) => {
        event.preventDefault();
        if (!editable || !valid) return;
        void controller.submit(() => {
          const current = controller.getSnapshot();
          const reader = authority.current;
          if (
            reader?.projectId !== projectId ||
            reader.chapterNumber !== chapterCreateNumber(current.form.chapter_number)
          )
            return undefined;
          return reader.read();
        });
      }}
    >
      <fieldset className={styles["fields"]} disabled={!editable}>
        <label htmlFor={`${id}-number`}>章节号</label>
        <input
          className={styles["textInput"]}
          id={`${id}-number`}
          name="chapter_number"
          inputMode="numeric"
          required
          value={form.chapter_number}
          onChange={(event) => {
            update({ chapter_number: event.currentTarget.value });
          }}
        />
        <label htmlFor={`${id}-title`}>章节标题</label>
        <input
          className={styles["textInput"]}
          id={`${id}-title`}
          name="title"
          required
          value={form.title}
          onChange={(event) => {
            update({ title: event.currentTarget.value });
          }}
        />
        {number === null ? null : (
          <ChapterRuleSelector
            projectId={projectId}
            chapterNumber={number}
            selectedId={form.rule_id}
            controller={controller}
            register={register}
          />
        )}
      </fieldset>
      <p>“规则”就是这章打算写什么。可以先建章，生成正文前再到「创作规则」补充。</p>
      {shownMessage === null ? null : (
        <div role="alert" className={styles["failure"]}>
          <span>{shownMessage}</span>
          {presentation?.kind === "api_error" ? (
            <ErrorReferences references={presentation.references} />
          ) : null}
        </div>
      )}
      {state.kind === "editing" && state.refreshError !== null ? (
        <>
          <p role="alert">相关列表读取失败，请重试。</p>
          <button
            type="button"
            onClick={() => {
              void controller.retryRefresh();
            }}
          >
            重新读取
          </button>
        </>
      ) : null}
      {state.kind === "settlement_pending" ? (
        <>
          <p>尚未确认创建结果；继续确认将复用原请求。</p>
          {presentation?.kind === "api_error" ? (
            <ErrorReferences references={presentation.references} />
          ) : null}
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
        <button className={styles["primary"]} type="submit" disabled={!editable || !valid}>
          {state.kind === "submitting"
            ? state.refreshing
              ? "正在读取列表…"
              : "正在创建…"
            : state.kind === "succeeded"
              ? "已创建"
              : "创建章节"}
        </button>
      )}
      {state.kind === "succeeded" && state.operation.writerUnavailable ? (
        <p>章节已创建；生成前请先补充规则和细纲。</p>
      ) : null}
      {state.kind === "succeeded" && state.refreshError !== null ? (
        <p role="alert">章节已创建，但列表刷新失败。</p>
      ) : null}
    </form>
  );
}
