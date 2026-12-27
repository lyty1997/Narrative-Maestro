"use client";

/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：渲染章节创建输入、可选规则断言与未知结果恢复。
 */

import * as React from "react";
import { createUuidV7 } from "@narrative-maestro/shared";
import { useQueries, useQueryClient } from "@tanstack/react-query";

import { missingProjectError, presentApiError } from "../../api/errors.ts";
import { withQueryReadTimeout } from "../../api/query-cache.ts";
import { qk } from "../../api/query-keys.ts";
import { isRetiredSessionQueryClient } from "../../api/session-query-client.ts";
import { ErrorReferences } from "../../ui/app-error-state.tsx";
import { findPlanLink } from "../rules/api.ts";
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
import { findVolume, useVolumes, volumeLabel } from "./volume-picker.tsx";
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
  const client = useQueryClient();
  const links = useQueries({
    queries: query.rules.map(({ id: ruleId }) => ({
      queryKey: qk.ruleLink(projectId, ruleId),
      enabled: () => !isRetiredSessionQueryClient(client),
      queryFn: ({ signal }: { signal: AbortSignal }) =>
        withQueryReadTimeout(
          signal,
          async (bounded) =>
            (await findPlanLink({ projectId, ruleId }, { signal: bounded, traceId: createUuidV7() })) !== null
        )
    }))
  });
  // 列表、关联分别刷新。选中及提交瞬间都核对当前结果，不能沿用变更前仍显示为可用的选项。
  const readAvailable = React.useCallback<ReadChapterRules>(
    () =>
      query.readCurrentRules()?.filter(({ id }) => {
        const state = client.getQueryState(qk.ruleLink(projectId, id));
        return (
          state?.status === "success" &&
          state.fetchStatus === "idle" &&
          !state.isInvalidated &&
          state.data === false
        );
      }),
    [query.readCurrentRules, client, projectId]
  );
  const multiple = query.rules.length > 1;
  const volumes = useVolumes(multiple ? projectId : null);
  const missingVolume =
    multiple &&
    volumes.items !== undefined &&
    query.rules.some((rule) => !findVolume(volumes.items, rule.volume_id));
  const [selectionError, setSelectionError] = React.useState<string | null>(null);
  const id = React.useId();
  React.useLayoutEffect(
    () => register({ projectId, chapterNumber, read: readAvailable }),
    [register, projectId, chapterNumber, readAvailable]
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
        暂不选安排
      </label>
      {query.isPending || (previousMissing && query.fetchStatus !== "idle") ? <p>正在查找本章安排…</p> : null}
      {failure || (previousMissing && query.fetchStatus === "idle") ? (
        <>
          <div role="alert" className={styles["failure"]}>
            <span>
              {failure ? `未能加载本章安排。${failure.message}` : "请重新加载本章安排。"}你也可以先创建章节。
            </span>
            {failure ? <ErrorReferences references={failure.references} /> : null}
          </div>
          <button
            type="button"
            onClick={() => {
              void query.refetch();
            }}
          >
            重新加载本章安排
          </button>
        </>
      ) : null}
      {query.isSuccess && query.rules.length === 0 ? <p>这一章还没有安排。</p> : null}
      {missingVolume ? (
        <p role="status">
          暂时无法显示分卷。
          <button type="button" onClick={volumes.retry}>
            重新加载分卷
          </button>
        </p>
      ) : null}
      {query.rules.map((rule, index) => {
        const link = links[index];
        const checked = link?.isSuccess && link.fetchStatus === "idle";
        return (
          <React.Fragment key={rule.id}>
            <label className={styles["choice"]} htmlFor={`${id}-selected-${rule.id}`}>
              <input
                id={`${id}-selected-${rule.id}`}
                type="radio"
                name={`${id}-rule`}
                checked={selectedId === rule.id.toLowerCase()}
                disabled={
                  query.fetchStatus !== "idle" ||
                  query.isError ||
                  !checked ||
                  link.data ||
                  (multiple && !findVolume(volumes.items, rule.volume_id))
                }
                onChange={() => {
                  const current = readAvailable()?.find(
                    (item) => item.id.toLowerCase() === rule.id.toLowerCase()
                  );
                  if (!current) {
                    setSelectionError("安排已有变化，请重新加载。");
                    return;
                  }
                  controller.selectRule(current.id);
                  setSelectionError(null);
                }}
              />
              使用这份安排{multiple ? " · " + volumeLabel(volumes.items, rule.volume_id) : ""}
              {rule.detailed_outline.trim() === "" ? "（还没写细纲）" : ""}
            </label>
            {link?.isError ? (
              <p role="alert">
                暂时无法确认这份安排的归属。
                <button type="button" onClick={() => void link.refetch()}>
                  重新核对归属
                </button>
              </p>
            ) : !checked ? (
              <p>正在核对安排归属…</p>
            ) : link.data ? (
              <p>已关联其他章节，不能用于新章。</p>
            ) : null}
            {rule.detailed_outline.trim() ? (
              <p className={styles["preview"]}>{rule.detailed_outline}</p>
            ) : null}
          </React.Fragment>
        );
      })}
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
      {selectedVisible ? null : <p role="alert">这份安排已不可用，请重新选择。</p>}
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
      <p>创建后就能自己写。想请助手生成正文，可以到“章节安排”补充这一章写什么。</p>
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
          <p role="alert">未能加载章节列表，请重试。</p>
          <button
            type="button"
            onClick={() => {
              void controller.retryRefresh();
            }}
          >
            刷新
          </button>
        </>
      ) : null}
      {state.kind === "settlement_pending" ? (
        <>
          <p>可能已经创建成功。点“查看创建结果”即可确认，填写的内容会保留。</p>
          {presentation?.kind === "api_error" ? (
            <ErrorReferences references={presentation.references} />
          ) : null}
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
        <button className={styles["primary"]} type="submit" disabled={!editable || !valid}>
          {state.kind === "submitting"
            ? state.refreshing
              ? "正在加载列表…"
              : "正在创建…"
            : state.kind === "succeeded"
              ? "已创建"
              : "创建章节"}
        </button>
      )}
      {state.kind === "succeeded" && state.operation.writerUnavailable ? (
        <p>章节已创建。可以直接开始写作。</p>
      ) : null}
      {state.kind === "succeeded" && state.refreshError !== null ? (
        <p role="alert">章节已创建，但列表刷新失败。</p>
      ) : null}
    </form>
  );
}
