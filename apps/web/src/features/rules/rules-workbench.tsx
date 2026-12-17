"use client";

/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：在项目工作台中装配权威 Rule 筛选、分页与受控操作。
 */

import { UuidSchema, type RuleResource } from "@narrative-maestro/shared";
import { useQueryClient, type QueryClient } from "@tanstack/react-query";
import * as React from "react";

import { presentApiError } from "../../api/errors.ts";
import type { RuleQueryFilters } from "../../api/query-keys.ts";
import { useFormFocus } from "../../ui/use-form-focus.ts";
import { WorkspaceLink } from "../../ui/workspace-link.tsx";
import { workspaceModulePath } from "../workspace/routes.ts";
import { AppState } from "../../ui/app-state.tsx";
import forms from "../workspace/author-forms.module.css";
import { useWorkspaceProject } from "../workspace/project-context.tsx";
import { RuleConflictView } from "./conflict-view.tsx";
import {
  acquireRuleCreateOwner,
  type RuleCreateController,
  type RuleCreateState
} from "./create-controller.ts";
import { RuleCreateFormView } from "./create-form.tsx";
import { PlanLink } from "./plan-link.tsx";
import { RulePatchFormView } from "./patch-form.tsx";
import { createRuleSelectionSession, type RuleSelectionSession } from "./selection-session.ts";
import { useRuleList } from "./use-rule-list.ts";
import styles from "./rules-workbench.module.css";

interface SessionEntry {
  readonly session: RuleSelectionSession;
  readonly unsubscribe: () => void;
}
function useCreateOwner(
  projectId: string,
  client: QueryClient,
  setShowCreate: (open: boolean) => void
): { owner: RuleCreateController | null; state: RuleCreateState | null } {
  const [binding, setBinding] = React.useState<{
    projectId: string;
    client: QueryClient;
    owner: RuleCreateController;
  } | null>(null);
  React.useEffect(() => {
    const { controller: owner, release } = acquireRuleCreateOwner(projectId, client);
    // 精确章节重读中断时，交接的已经是带失败基线的编辑态。
    const initial = owner.getSnapshot();
    setShowCreate(initial.kind !== "editing" || initial.baseline !== null);
    setBinding({ projectId, client, owner });
    return release;
  }, [projectId, client, setShowCreate]);
  const owner = binding?.projectId === projectId && binding.client === client ? binding.owner : null;
  const subscribe = React.useCallback(
    (listener: () => void) => owner?.subscribe(listener) ?? (() => undefined),
    [owner]
  );
  const read = React.useCallback(() => owner?.getSnapshot() ?? null, [owner]);
  return { owner, state: React.useSyncExternalStore(subscribe, read, () => null) };
}

function SelectionPane({
  panel,
  rule,
  session,
  refresh
}: Readonly<{
  panel: React.RefObject<HTMLElement | null>;
  rule: Readonly<RuleResource>;
  session: RuleSelectionSession;
  refresh: () => void;
}>): React.ReactElement {
  const state = React.useSyncExternalStore(session.subscribe, session.getSnapshot, session.getSnapshot);
  const displayed = state.patch.kind === "editing" ? state.patch.base : state.patch.attempt.base;
  return (
    <section ref={panel} tabIndex={-1} className={styles["editor"]} aria-label="当前章节规则">
      <h2>第 {rule.chapter_number} 章</h2>
      <details>
        <summary>版本 {displayed.revision} · 查看分卷</summary>卷 {rule.volume_id}
      </details>
      {state.ownerVersion > 0 && session.isClean() ? (
        <p role="status">已载入第 {displayed.revision} 版安排。</p>
      ) : null}
      {!state.patchBlocked && session.isClean() ? (
        <PlanLink key={displayed.revision} rule={displayed} session={session} />
      ) : null}
      {displayed.detailed_outline.trim() === "" ? <p>补充本章细纲并保存，就能生成正文。</p> : null}
      {state.error === null ? null : <p role="alert">规则操作状态异常，请重新读取。</p>}
      {state.error === null && state.authorityChanged && state.patch.kind === "editing" ? (
        <div className={styles["notice"]}>
          <p role="alert">列表中的规则已变化，旧表单暂不能保存。</p>
          <button type="button" onClick={session.reloadAuthoritative}>
            放弃本地修改并加载当前列表版本
          </button>
        </div>
      ) : null}
      <div className={styles["formPanel"]}>
        <RulePatchFormView
          key={state.ownerVersion}
          controller={state.patchController}
          disabled={state.patchBlocked}
        />
      </div>
      {state.patch.kind === "succeeded" && state.patch.refreshError !== null ? (
        <button type="button" onClick={refresh}>
          重新读取规则
        </button>
      ) : null}
      <RuleConflictView controller={state.conflictController} />
    </section>
  );
}

function RetainedOperation({
  entry,
  rule,
  select
}: Readonly<{
  entry: SessionEntry;
  rule: Readonly<RuleResource> | undefined;
  select: (id: string) => void;
}>): React.ReactElement {
  const state = React.useSyncExternalStore(
    entry.session.subscribe,
    entry.session.getSnapshot,
    entry.session.getSnapshot
  );
  const patch = state.patch;
  const form = patch.kind === "editing" ? patch.form : patch.attempt.form;
  return (
    <section className={styles["notice"]} aria-label="保留的规则操作">
      <p>
        第 {patch.kind === "editing" ? patch.base.chapter_number : patch.attempt.base.chapter_number}{" "}
        章有未保存或未结算的操作。
      </p>
      {rule === undefined ? (
        <p>该规则不在当前筛选结果，暂不能保存。</p>
      ) : (
        <button
          type="button"
          onClick={() => {
            select(rule.id);
          }}
        >
          继续处理
        </button>
      )}
      {rule === undefined ? (
        <pre>{`细纲：\n${form.detailed_outline}\n写作约束：\n${form.writing_constraints}\n钩子：\n${form.hook_design}`}</pre>
      ) : null}
      {patch.kind === "outcome_unknown" ? (
        <button
          type="button"
          onClick={() => {
            void state.patchController.checkAgain();
          }}
        >
          重新读取结果
        </button>
      ) : null}
      <RuleConflictView controller={state.conflictController} allowLoad={false} />
    </section>
  );
}

function ProjectRulesWorkbench({ projectId }: Readonly<{ projectId: string }>): React.ReactElement {
  const client = useQueryClient();
  const [filters, setFilters] = React.useState<RuleQueryFilters>({});
  const [chapterInput, setChapterInput] = React.useState("");
  const [volumeInput, setVolumeInput] = React.useState("");
  const [filterError, setFilterError] = React.useState<string | null>(null);
  const [selectedId, setSelectedId] = React.useState<string | null>(null);
  const [showCreate, setShowCreate] = React.useState(false);
  const creation = useFormFocus();
  const editing = useFormFocus();
  const [pendingCreate, setPendingCreate] = React.useState<{
    id: string;
    chapter: number;
    volume: string;
  } | null>(null);
  const [selectionError, setSelectionError] = React.useState<unknown>(null);
  const [refreshError, setRefreshError] = React.useState<unknown>(null);
  const [recoveredCreate, setRecoveredCreate] = React.useState<string | null>(null);
  const [manualRefreshEpoch, setManualRefreshEpoch] = React.useState(0);
  const query = useRuleList(projectId, filters);
  const create = useCreateOwner(projectId, client, setShowCreate);
  const entries = React.useRef(new Map<string, SessionEntry>()).current;
  const mounted = React.useRef(false);
  const selectedRef = React.useRef<string | null>(null);
  const handledCreate = React.useRef<string | null>(null);
  const handledRefresh = React.useRef(0);
  const scopeVersion = React.useRef(0);
  const [, changed] = React.useReducer((value: number) => value + 1, 0);
  const authority = React.useRef<readonly Readonly<RuleResource>[]>([]);
  authority.current =
    (query.isSuccess || query.isFetchNextPageError) && query.fetchStatus === "idle" ? query.rules : [];
  const readAuthority = React.useRef(query.readCurrentRules);
  readAuthority.current = query.readCurrentRules;

  React.useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      for (const entry of entries.values()) {
        entry.unsubscribe();
        entry.session.dispose();
      }
      entries.clear();
    };
  }, [entries]);
  const removeEntry = React.useCallback(
    (id: string): void => {
      const entry = entries.get(id);
      if (entry === undefined) return;
      entry.unsubscribe();
      entry.session.dispose();
      entries.delete(id);
      if (mounted.current) changed();
    },
    [entries]
  );
  const evictPrevious = React.useCallback(
    (next: string | null): void => {
      const previous = selectedRef.current;
      if (previous !== null && previous !== next && entries.get(previous)?.session.canEvict())
        removeEntry(previous);
    },
    [entries, removeEntry]
  );
  const clearSelection = React.useCallback(() => {
    evictPrevious(null);
    selectedRef.current = null;
    setSelectedId(null);
  }, [evictPrevious]);
  const select = React.useCallback(
    (id: string): void => {
      const rule = readAuthority.current()?.find((candidate) => candidate.id === id);
      if (rule?.project_id !== projectId) {
        setSelectionError(new Error("规则不在当前权威列表"));
        return;
      }
      evictPrevious(id);
      if (!entries.has(id)) {
        try {
          const session = createRuleSelectionSession(rule, client, () =>
            selectedRef.current === id
              ? readAuthority.current()?.find((candidate) => candidate.id === id)
              : undefined
          );
          const unsubscribe = session.subscribe(() => {
            if (mounted.current) changed();
          });
          entries.set(id, { session, unsubscribe });
        } catch (failure: unknown) {
          setSelectionError(failure);
          return;
        }
      }
      selectedRef.current = id;
      entries.get(id)?.session.sync();
      setSelectedId(id);
      setSelectionError(null);
    },
    [client, entries, projectId, evictPrevious]
  );
  React.useEffect(() => {
    const rows = query.readCurrentRules();
    const freshlyRead = manualRefreshEpoch !== handledRefresh.current && rows !== undefined;
    for (const entry of entries.values()) entry.session.sync(freshlyRead);
    if (freshlyRead) handledRefresh.current = manualRefreshEpoch;
    if (
      rows !== undefined &&
      selectedRef.current !== null &&
      !rows.some((rule) => rule.id === selectedRef.current)
    ) {
      clearSelection();
    }
  }, [
    clearSelection,
    entries,
    manualRefreshEpoch,
    query.status,
    query.fetchStatus,
    query.readCurrentRules,
    query.rules
  ]);
  React.useEffect(() => {
    if (create.state?.kind !== "succeeded") return;
    const key = create.state.operation.identity.idempotencyKey;
    if (create.state.refreshError !== null) return;
    if (handledCreate.current === key) return;
    handledCreate.current = key;
    const rule = create.state.rule;
    scopeVersion.current += 1;
    readAuthority.current = () => undefined;
    clearSelection();
    setChapterInput(String(rule.chapter_number));
    setVolumeInput(rule.volume_id);
    setFilters({ chapter_number: rule.chapter_number, volume_id: rule.volume_id });
    setPendingCreate({ id: rule.id, chapter: rule.chapter_number, volume: rule.volume_id });
  }, [clearSelection, create.state]);
  React.useEffect(() => {
    if (
      pendingCreate === null ||
      filters.chapter_number !== pendingCreate.chapter ||
      filters.volume_id !== pendingCreate.volume
    )
      return;
    // 旧空页在离线暂停时仍可呈现 success。只有当前筛选已提交的权威读取能结算待选择的 ID。
    const rows = query.readCurrentRules();
    if (!rows) return;
    const rule = rows.find((candidate) => candidate.id === pendingCreate.id);
    if (rule === undefined) setSelectionError(new Error("创建成功但权威列表没有返回该规则"));
    else select(rule.id);
    setPendingCreate(null);
  }, [
    filters.chapter_number,
    filters.volume_id,
    pendingCreate,
    query.status,
    query.fetchStatus,
    query.readCurrentRules,
    query.rules,
    select
  ]);

  const applyFilters = (event: React.SubmitEvent<HTMLFormElement>): void => {
    event.preventDefault();
    if (chapterInput !== "" && (!/^[1-9][0-9]*$/u.test(chapterInput) || Number(chapterInput) > 100_000)) {
      setFilterError("章节号必须为 1 至 100000 的整数。");
      return;
    }
    const volume = volumeInput.trim().toLowerCase();
    if (volume !== "" && !UuidSchema.safeParse(volume).success) {
      setFilterError("卷 ID 格式不合法。");
      return;
    }
    setFilterError(null);
    scopeVersion.current += 1;
    readAuthority.current = () => undefined;
    setVolumeInput(volume);
    clearSelection();
    setPendingCreate(null);
    setFilters({
      ...(chapterInput === "" ? {} : { chapter_number: Number(chapterInput) }),
      ...(volume === "" ? {} : { volume_id: volume })
    });
  };
  const refresh = (): void => {
    setRefreshError(null);
    const scope = scopeVersion.current;
    const operation = create.state?.kind === "succeeded" ? create.state.operation : null;
    void query
      .refetch()
      .then((result) => {
        if (!mounted.current || scope !== scopeVersion.current) return;
        if (result.isError) setRefreshError(result.error);
        else if (!query.readCurrentRules()) setRefreshError(new Error("规则列表尚未完成权威读取"));
        else {
          setManualRefreshEpoch((epoch) => epoch + 1);
          if (operation) {
            create.owner?.confirmRefresh(operation);
            setRecoveredCreate(operation.identity.idempotencyKey);
          }
        }
      })
      .catch((failure: unknown) => {
        if (mounted.current && scope === scopeVersion.current) setRefreshError(failure);
      });
  };
  const startCreate = (): void => {
    if (create.owner === null || create.state === null) return;
    creation.focus();
    if (create.state.kind === "succeeded") create.owner.startNew();
    setShowCreate(true);
  };
  if (query.isPending || create.owner === null || create.state === null)
    return (
      <AppState
        model={{
          kind: "loading",
          title: "正在读取规则",
          description: "正在加载当前项目的章节规则。",
          skeletonRows: 3
        }}
      />
    );
  if (query.isError) {
    const presentation = presentApiError(query.error);
    if (presentation.kind === "api_error" && presentation.httpStatus === 401)
      return (
        <AppState
          model={{
            kind: "unauthorized",
            title: "登录状态已失效",
            description: "请重新登录后查看规则。",
            actions: []
          }}
        />
      );
    if (
      presentation.kind === "api_error" &&
      presentation.httpStatus === 404 &&
      presentation.errorCode === "project.not_found"
    )
      return (
        <AppState
          model={{
            kind: "not_found",
            title: "找不到该项目",
            description: "项目可能已删除，或不属于当前工作区。",
            actions: []
          }}
        />
      );
    if (!query.isFetchNextPageError || !query.hasNextPage)
      return (
        <AppState
          model={{
            kind: "error",
            title:
              presentation.errorCode === "request.invalid_cursor" ? "列表状态已失效，请刷新" : "规则加载失败",
            error: query.error,
            actions: [
              { kind: "action", id: "retry-rules", label: "重新读取", intent: "primary", onSelect: refresh }
            ]
          }}
        />
      );
  }
  const selected = selectedId === null ? undefined : authority.current.find((rule) => rule.id === selectedId);
  const selectedEntry = selectedId === null ? undefined : entries.get(selectedId);
  const retained = [...entries.entries()].filter(
    ([id, entry]) => (id !== selectedId || selected === undefined) && !entry.session.isClean()
  );
  return (
    <section className={`${styles["workbench"]} ${forms["forms"]}`} aria-label="规则工作台">
      <header className={styles["header"]}>
        <div>
          <h1>章节规则</h1>
          <p>每章一份写作安排。用几句话写下谁做了什么、故事在哪里转折，生成正文时会用到。</p>
        </div>
        <div className={styles["actions"]}>
          <button type="button" disabled={query.isFetching} onClick={refresh}>
            重新读取
          </button>
          <button className={forms["primary"]} type="button" onClick={startCreate}>
            新建规则
          </button>
        </div>
      </header>
      {showCreate ? (
        <section
          ref={creation.panel}
          tabIndex={-1}
          className={styles["createPanel"]}
          aria-label="新建章节规则"
        >
          <div className={styles["sectionHeading"]}>
            <h2>{create.state.kind === "succeeded" ? "已创建规则" : "新建规则"}</h2>
            <button
              type="button"
              onClick={() => {
                setShowCreate(false);
              }}
            >
              收起
            </button>
          </div>
          {create.state.kind === "succeeded" &&
          (create.state.refreshError === null ||
            recoveredCreate === create.state.operation.identity.idempotencyKey) ? (
            <div className={forms["success"]} role="status">
              <p>
                已保存第 {create.state.rule.chapter_number} 章的安排。
                {create.state.writerUnavailable
                  ? "还没有填写本章细纲，补充后就能生成正文。"
                  : "可在章节列表打开或创建这一章。"}
              </p>
              <WorkspaceLink href={workspaceModulePath(projectId, "chapters")}>前往章节创作</WorkspaceLink>
            </div>
          ) : (
            <RuleCreateFormView controller={create.owner} />
          )}
          {create.state.kind === "succeeded" ? (
            <button type="button" onClick={startCreate}>
              继续新建
            </button>
          ) : null}
        </section>
      ) : null}
      <form onSubmit={applyFilters} aria-label="规则筛选">
        <details>
          <summary>
            筛选章节{filters.chapter_number ? ` · 第 ${filters.chapter_number} 章` : ""}
            {filters.volume_id ? " · 已限定分卷" : ""}
          </summary>
          <div className={styles["filters"]}>
            <label>
              章节号
              <input
                inputMode="numeric"
                value={chapterInput}
                onChange={(event) => {
                  setChapterInput(event.currentTarget.value);
                }}
              />
            </label>
            <label>
              卷 ID
              <input
                value={volumeInput}
                onChange={(event) => {
                  setVolumeInput(event.currentTarget.value);
                }}
              />
            </label>
            <button type="submit">应用筛选</button>
          </div>
        </details>
      </form>
      {filterError === null ? null : <p role="alert">{filterError}</p>}
      {selectionError === null ? null : <p role="alert">无法安全定位规则，请重新读取。</p>}
      {refreshError === null ? null : <p role="alert">规则读取失败，请稍后重试。</p>}
      <div
        className={styles["layout"]}
        hidden={showCreate && query.rules.length === 0 && !query.isFetchNextPageError}
      >
        <section className={styles["list"]} aria-label="章节规则列表">
          <h2>规则列表</h2>
          {query.rules.length === 0 ? (
            <AppState
              model={{
                kind: "empty",
                title: "没有章节规则",
                description: "新建规则，写下这章想讲的事。",
                actions: [
                  {
                    kind: "action",
                    id: "create-rule",
                    label: "创建规则",
                    intent: "primary",
                    onSelect: startCreate
                  }
                ]
              }}
            />
          ) : (
            <ul>
              {query.rules.map((rule) => (
                <li key={rule.id}>
                  <button
                    type="button"
                    aria-label={`第 ${rule.chapter_number} 章`}
                    aria-pressed={selectedId === rule.id}
                    disabled={query.fetchStatus !== "idle"}
                    onClick={() => {
                      select(rule.id);
                      editing.focus();
                    }}
                  >
                    第 {rule.chapter_number} 章
                    <span className={styles["preview"]}>
                      {rule.detailed_outline.trim() || "还没写本章细纲"}
                    </span>
                  </button>
                  {entries.get(rule.id)?.session.isClean() === false ? <small>有未完成操作</small> : null}
                </li>
              ))}
            </ul>
          )}
          {query.isFetchNextPageError ? <p role="alert">加载更多规则失败，请重试。</p> : null}
          {query.hasNextPage ? (
            <button
              type="button"
              disabled={query.isFetchingNextPage}
              onClick={() => {
                void query.loadMore();
              }}
            >
              {query.isFetchingNextPage ? "正在加载…" : "加载更多"}
            </button>
          ) : null}
        </section>
        {selected !== undefined && selectedEntry !== undefined ? (
          <SelectionPane
            panel={editing.panel}
            key={selectedId}
            rule={selected}
            session={selectedEntry.session}
            refresh={refresh}
          />
        ) : selectedEntry && query.fetchStatus !== "idle" ? (
          <section className={styles["refreshing"]} role="status">
            正在读取最新的章节安排…
          </section>
        ) : (
          <section className={styles["editor"]} hidden={query.rules.length === 0}>
            <h2>选择一条规则</h2>
            <p>打开一章，查看或修改写作安排。</p>
          </section>
        )}
      </div>
      {retained.length > 0 ? (
        <aside className={styles["retained"]} aria-label="待处理规则操作">
          <h2>待处理的规则操作</h2>
          {retained.map(([id, entry]) => (
            <RetainedOperation
              key={id}
              entry={entry}
              rule={authority.current.find((rule) => rule.id === id)}
              select={select}
            />
          ))}
        </aside>
      ) : null}
    </section>
  );
}

export function RulesWorkbench(): React.ReactElement {
  const project = useWorkspaceProject();
  return <ProjectRulesWorkbench key={project.id} projectId={project.id} />;
}
