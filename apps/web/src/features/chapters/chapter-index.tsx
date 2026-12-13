"use client";

/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：装配项目章节权威列表、创建控制器与确认成功后的精确导航。
 */

import { useQueryClient, type QueryClient } from "@tanstack/react-query";
import LinkModule from "next/link.js";
import * as React from "react";

import { missingProjectError, presentApiError, type KnownApiErrorPresentation } from "../../api/errors.ts";
import { useAppRouter } from "../../api/navigation.ts";
import { qk } from "../../api/query-keys.ts";
import { isRetiredSessionQueryClient } from "../../api/session-query-client.ts";
import { presentChapterStatus, presentDraftStatus } from "../../api/statuses.ts";
import { ErrorReferences } from "../../ui/app-error-state.tsx";
import { AppState } from "../../ui/app-state.tsx";
import { AppStateFrame } from "../../ui/app-state-frame.tsx";
import { SessionDate } from "../auth/session-date.tsx";
import { useWorkspaceProject } from "../workspace/project-context.tsx";
import { chapterDetailPath } from "../workspace/routes.ts";
import type { ChapterListItem } from "./api.ts";
import {
  acquireChapterCreateOwner,
  chapterCreateMissingProject,
  type ChapterCreateController,
  type ChapterCreateState
} from "./create-controller.ts";
import { ChapterCreateFormView } from "./create-form.tsx";
import { useChapterList, type ChapterListQueryResult } from "./use-chapter-list.ts";
import styles from "./chapter-index.module.css";

const Link = LinkModule.default;

function useCreateOwner(
  projectId: string,
  client: QueryClient
): { owner: ChapterCreateController | null; state: ChapterCreateState | null } {
  const [binding, setBinding] = React.useState<{
    projectId: string;
    client: QueryClient;
    owner: ChapterCreateController;
  } | null>(null);
  React.useLayoutEffect(() => {
    const { controller: owner, release } = acquireChapterCreateOwner(projectId, client);
    setBinding({ projectId, client, owner });
    return release;
  }, [projectId, client]);
  const owner = binding?.projectId === projectId && binding.client === client ? binding.owner : null;
  const subscribe = React.useCallback(
    (listener: () => void) => owner?.subscribe(listener) ?? (() => undefined),
    [owner]
  );
  const read = React.useCallback(() => owner?.getSnapshot() ?? null, [owner]);
  return { owner, state: React.useSyncExternalStore(subscribe, read, () => null) };
}

function observe(operation: Promise<unknown>): void {
  void operation.catch(() => undefined);
}

function ChapterCard({ chapter }: Readonly<{ chapter: ChapterListItem }>): React.ReactElement {
  const status = presentChapterStatus(chapter.status);
  const draft = presentDraftStatus(chapter.draft_substate);
  return (
    <li className={styles["item"]}>
      <Link
        className={styles["card"]}
        href={chapterDetailPath(chapter.project_id, chapter.id)}
        aria-label={`进入第 ${chapter.chapter_number} 章：${chapter.title}`}
      >
        <span className={styles["topline"]}>
          <span className={styles["number"]}>第 {chapter.chapter_number} 章</span>
          <span className={styles["badge"]} data-tone={status.tone}>
            {status.label}
          </span>
        </span>
        <strong className={styles["title"]}>{chapter.title}</strong>
        <span className={styles["details"]}>
          <span>{draft.label}</span>
          <span>{chapter.git_ref === null ? "暂无版本" : "已有版本"}</span>
          <span>{chapter.has_unpublished_draft ? "有未发布草稿" : "无未发布草稿"}</span>
        </span>
        {chapter.draft_updated_at === null ? null : (
          <span className={styles["draftTime"]}>
            草稿更新于 <SessionDate instant={chapter.draft_updated_at} />
          </span>
        )}
        <span className={styles["open"]}>查看章节 →</span>
      </Link>
    </li>
  );
}

function ChapterList({
  query,
  focusCreate
}: Readonly<{ query: ChapterListQueryResult; focusCreate: (() => void) | null }>): React.ReactNode {
  if (query.isPending)
    return (
      <AppState
        model={{
          kind: "loading",
          title: "正在读取章节",
          description: "正在加载当前项目的章节列表。",
          skeletonRows: 3
        }}
      />
    );
  if (query.isError && query.chapters.length === 0)
    return (
      <AppState
        model={{
          kind: "error",
          title: "章节加载失败",
          error: query.error,
          actions: [
            {
              kind: "action",
              id: "retry-chapters",
              label: "重新读取",
              intent: "primary",
              onSelect: () => {
                observe(query.refetch());
              }
            }
          ]
        }}
      />
    );
  if (query.chapters.length === 0)
    return (
      <AppState
        model={{
          kind: "empty",
          title: "从第一章开始",
          description: "当前项目还没有章节，可以先创建章节再补充创作规则。",
          actions:
            focusCreate === null
              ? []
              : [
                  {
                    kind: "action",
                    id: "focus-create-chapter",
                    label: "创建第一章",
                    intent: "primary",
                    onSelect: focusCreate
                  }
                ]
        }}
      />
    );
  const continuationFailed = query.isFetchNextPageError || query.isError;
  return (
    <>
      <p className={styles["count"]}>已加载 {query.chapters.length} 章</p>
      <ul className={styles["list"]} aria-label="章节列表">
        {query.chapters.map((chapter) => (
          <ChapterCard key={chapter.id} chapter={chapter} />
        ))}
      </ul>
      {continuationFailed ? (
        <AppState
          model={{
            kind: "error",
            title: query.isFetchNextPageError ? "更多章节加载失败" : "章节刷新失败",
            error: query.error,
            actions: [
              {
                kind: "action",
                id: "retry-chapter-continuation",
                label: query.isFetchNextPageError ? "重试加载更多" : "重新读取",
                intent: "secondary",
                onSelect: () => {
                  observe(query.isFetchNextPageError ? query.loadMore() : query.refetch());
                }
              }
            ]
          }}
        />
      ) : query.hasNextPage ? (
        <button
          className={styles["loadMore"]}
          type="button"
          disabled={query.isFetchingNextPage}
          onClick={() => {
            observe(query.loadMore());
          }}
        >
          {query.isFetchingNextPage ? "正在加载…" : "加载更多"}
        </button>
      ) : null}
    </>
  );
}

function AvailableProjectChapters({
  projectId,
  query,
  onProjectMissing
}: Readonly<{
  projectId: string;
  query: ChapterListQueryResult;
  onProjectMissing: (error: KnownApiErrorPresentation) => void;
}>): React.ReactElement | null {
  const client = useQueryClient();
  const router = useAppRouter();
  const { owner, state } = useCreateOwner(projectId, client);
  const createRef = React.useRef<HTMLElement>(null);
  const navigated = React.useRef<string | null>(null);
  const [navigationError, setNavigationError] = React.useState(false);
  const [destination, setDestination] = React.useState<string | null>(null);
  const missing = React.useMemo(() => chapterCreateMissingProject(state), [state]);
  const blocked = React.useRef(false);
  const blockProject = React.useCallback(
    (error: KnownApiErrorPresentation) => {
      blocked.current = true;
      onProjectMissing(error);
    },
    [onProjectMissing]
  );
  React.useLayoutEffect(() => {
    if (missing) blockProject(missing);
  }, [missing, blockProject]);
  const navigateCreated = React.useCallback(() => {
    if (
      blocked.current ||
      missing ||
      isRetiredSessionQueryClient(client) ||
      owner?.projectId !== projectId ||
      state?.kind !== "succeeded"
    )
      return;
    const current = owner.getSnapshot();
    if (
      current.kind !== "succeeded" ||
      current.operation.identity.idempotencyKey !== state.operation.identity.idempotencyKey
    )
      return;
    const key = state.operation.identity.idempotencyKey;
    if (navigated.current === key) return;
    navigated.current = key;
    const path = chapterDetailPath(projectId, state.chapter.id);
    try {
      router.push(path);
    } catch {
      navigated.current = null;
      setNavigationError(true);
      return;
    }
    if (isRetiredSessionQueryClient(client)) return;
    // push 只启动路由切换；页面离开前仍保持创建入口关闭。
    setDestination(path);
    // 成功由控制器确认；消费结果后返回列表不会重复跳转或重新发送。
    owner.startNew();
  }, [client, missing, owner, projectId, router, state]);
  React.useEffect(() => {
    if (!navigationError) navigateCreated();
  }, [navigateCreated, navigationError]);

  if (missing) return null;
  return (
    <section className={styles["index"]} aria-labelledby="chapter-index-title">
      <header className={styles["header"]}>
        <p className={styles["eyebrow"]}>WRITING</p>
        <h1 id="chapter-index-title">章节创作</h1>
        <p>在这里安排故事的章节，逐步完成创作。</p>
      </header>
      {navigationError ? (
        <div className={styles["navigationError"]} role="alert">
          <p>章节已创建，但暂时无法进入详情。</p>
          <button
            type="button"
            onClick={() => {
              setNavigationError(false);
              navigateCreated();
            }}
          >
            再次进入章节
          </button>
        </div>
      ) : null}
      <div className={styles["layout"]}>
        <section className={styles["panel"]} aria-labelledby="chapter-list-title">
          <h2 id="chapter-list-title">章节列表</h2>
          <ChapterList
            query={query}
            focusCreate={destination === null ? () => createRef.current?.focus() : null}
          />
        </section>
        <section
          className={styles["panel"]}
          aria-labelledby="chapter-create-title"
          ref={createRef}
          tabIndex={-1}
        >
          <h2 id="chapter-create-title">创建章节</h2>
          <p className={styles["hint"]}>从章节号和标题开始，规则可以稍后补充。</p>
          {destination !== null ? (
            <div className={styles["confirmed"]} role="status">
              <p>章节已创建，正在进入详情。</p>
              <Link href={destination}>进入已创建章节</Link>
            </div>
          ) : owner === null ? (
            <p>正在准备创建表单…</p>
          ) : (
            <ChapterCreateFormView controller={owner} onProjectMissing={blockProject} />
          )}
        </section>
      </div>
    </section>
  );
}

// 只要旧条目仍在缓存中，重新进入页面也要等新的列表确认项目存在。
const missingProjects = new WeakSet<object>();

function ProjectChapterIndex({ projectId }: Readonly<{ projectId: string }>): React.ReactElement {
  const client = useQueryClient();
  const query = useChapterList(projectId);
  const entry = client.getQueryCache().find({ queryKey: qk.chapters(projectId), exact: true });
  const [reported, setReported] = React.useState<KnownApiErrorPresentation | null>(null);
  const presentation = presentApiError(query.error);
  const missing = React.useMemo(() => missingProjectError(query.error) ?? reported, [query.error, reported]);
  React.useLayoutEffect(() => {
    if (!entry) return;
    if (missing) {
      missingProjects.add(entry);
      observe(
        client.invalidateQueries({ queryKey: qk.chapters(projectId), exact: true, refetchType: "none" })
      );
      observe(client.invalidateQueries({ queryKey: qk.rulesRoot(projectId), refetchType: "none" }));
    } else if (query.isSuccess) missingProjects.delete(entry);
  }, [client, entry, missing, projectId, query.isSuccess]);
  if (query.isError && presentation.kind === "api_error" && presentation.httpStatus === 401)
    return (
      <AppState
        model={{
          kind: "unauthorized",
          title: "登录状态已失效",
          description: "请重新登录后查看章节。",
          actions: []
        }}
      />
    );
  if (missing)
    return (
      <AppStateFrame
        eyebrow="未找到内容"
        title="找不到该项目"
        description="项目可能已删除，或不属于当前工作区。"
        role="status"
        tone="neutral"
        actions={[]}
      >
        <div className={styles["missingReferences"]}>
          <ErrorReferences references={missing.references} />
        </div>
      </AppStateFrame>
    );
  if (entry && missingProjects.has(entry) && !query.isSuccess)
    return <ChapterList query={query} focusCreate={null} />;
  return <AvailableProjectChapters projectId={projectId} query={query} onProjectMissing={setReported} />;
}

export function ChapterIndex(): React.ReactElement {
  const project = useWorkspaceProject();
  // 项目切换同步卸载旧视图，避免旧表单或旧列表在新项目出现。
  return <ProjectChapterIndex key={project.id} projectId={project.id} />;
}
