"use client";

/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：组合权威 Project cursor list、四字段创建表单与精确项目工作台导航。
 */

import * as React from "react";
import { useCallback, useEffect, useRef } from "react";

import { useAppRouter } from "../../api/navigation.ts";
import { presentProjectStatus } from "../../api/statuses.ts";
import { AppState } from "../../ui/app-state.tsx";
import { useAuthSession } from "../auth/provider.tsx";
import { CreateProjectForm } from "./create-project-form.tsx";
import type { ProjectListItem } from "./api.ts";
import { useProjectCreate, type ProjectCreateController } from "./use-project-create.ts";
import { useProjectList } from "./use-project-list.ts";
import styles from "./projects-hub.module.css";

const DEFAULT_TIME_ZONE = "Asia/Shanghai";

export interface ProjectsHubListState {
  readonly projects: readonly ProjectListItem[];
  readonly error: unknown;
  readonly isPending: boolean;
  readonly isError: boolean;
  readonly isRefetching: boolean;
  readonly isFetchingNextPage: boolean;
  readonly isFetchNextPageError: boolean;
  readonly hasNextPage: boolean | undefined;
  readonly retry: () => Promise<unknown>;
  readonly loadMore: () => Promise<void>;
}

export interface ProjectsHubViewProps {
  readonly accountAction?: React.ReactNode;
  readonly createController: ProjectCreateController;
  readonly list: ProjectsHubListState;
  readonly timeZone: string;
}

export interface ProjectCreateNavigationProps {
  readonly controller: ProjectCreateController;
  readonly navigate: (path: string) => void;
}

export function projectInspirationPath(projectId: string): string {
  return `/projects/${encodeURIComponent(projectId)}/inspiration`;
}

export function ProjectCreateNavigation({
  controller,
  navigate
}: Readonly<ProjectCreateNavigationProps>): null {
  const navigatedProjectRef = useRef<string | null>(null);

  useEffect(() => {
    const { state } = controller;
    if (state.kind !== "succeeded" || navigatedProjectRef.current === state.project.id) return;
    navigatedProjectRef.current = state.project.id;
    navigate(projectInspirationPath(state.project.id));
  }, [controller, navigate]);

  return null;
}

function observe(operation: Promise<unknown>): void {
  // Query/controller 会把失败投影回可见状态；这里仅终止事件回调产生的裸 rejection。
  void operation.catch(() => undefined);
}

function formatUpdatedAt(isoDate: string, timeZone: string): string {
  const options: Intl.DateTimeFormatOptions = {
    day: "2-digit",
    month: "2-digit",
    timeZone,
    year: "numeric"
  };
  let formatter: Intl.DateTimeFormat;
  try {
    formatter = new Intl.DateTimeFormat("en-US", options);
  } catch (error: unknown) {
    if (!(error instanceof RangeError)) {
      throw error instanceof Error
        ? error
        : new Error("Project timezone formatter 初始化失败", { cause: error });
    }
    formatter = new Intl.DateTimeFormat("en-US", { ...options, timeZone: DEFAULT_TIME_ZONE });
  }
  const parts = formatter.formatToParts(new Date(isoDate));
  const calendar = new Map(parts.map((part) => [part.type, part.value]));
  const year = calendar.get("year");
  const month = calendar.get("month");
  const day = calendar.get("day");
  if (year === undefined || month === undefined || day === undefined) {
    throw new Error("Project updated_at 无法投影为会话日历日期");
  }
  return `${year}.${month}.${day}`;
}

function ProjectCard({
  project,
  timeZone
}: Readonly<{ project: ProjectListItem; timeZone: string }>): React.ReactElement {
  const status = presentProjectStatus(project.status);
  return (
    <li className={styles["projectItem"]}>
      <a
        aria-label={`进入项目：${project.title}`}
        className={styles["projectLink"]}
        href={projectInspirationPath(project.id)}
      >
        <span className={styles["projectAccent"]} aria-hidden="true" />
        <span className={styles["projectBody"]}>
          <span className={styles["projectTopline"]}>
            <span className={styles["projectStatus"]} data-tone={status.tone}>
              {status.label}
            </span>
            <time className={styles["projectTime"]} dateTime={project.updated_at}>
              更新于 {formatUpdatedAt(project.updated_at, timeZone)}
            </time>
          </span>
          <strong className={styles["projectTitle"]}>{project.title}</strong>
          <span className={styles["projectOpen"]}>
            进入工作台 <span aria-hidden="true">→</span>
          </span>
        </span>
      </a>
    </li>
  );
}

function ProjectListRegion({
  list,
  onCreateRequested,
  timeZone
}: Readonly<{
  list: ProjectsHubListState;
  onCreateRequested: () => void;
  timeZone: string;
}>): React.ReactNode {
  if (list.isPending) {
    return (
      <AppState
        model={{
          kind: "loading",
          title: "正在读取项目",
          description: "正在从当前工作区加载权威项目列表。",
          skeletonRows: 3
        }}
      />
    );
  }

  if (list.isError && list.projects.length === 0) {
    return (
      <AppState
        model={{
          kind: "error",
          title: "项目列表加载失败",
          error: list.error,
          actions: [
            {
              kind: "action",
              id: "retry-project-list",
              label: "重新加载",
              intent: "primary",
              onSelect: () => {
                observe(list.retry());
              }
            }
          ]
        }}
      />
    );
  }

  if (list.projects.length === 0) {
    return (
      <AppState
        model={{
          kind: "empty",
          title: "从第一个故事开始",
          description: "当前工作区还没有项目。填写创建表单，建立你的第一部作品。",
          actions: [
            {
              kind: "action",
              id: "focus-project-create",
              label: "开始创建",
              intent: "primary",
              onSelect: onCreateRequested
            }
          ]
        }}
      />
    );
  }

  const continuationFailed = list.isFetchNextPageError || list.isError;
  return (
    <>
      <ul className={styles["projectList"]} aria-label="项目列表">
        {list.projects.map((project) => (
          <ProjectCard key={project.id} project={project} timeZone={timeZone} />
        ))}
      </ul>

      {continuationFailed ? (
        <div className={styles["continuationError"]}>
          <AppState
            model={{
              kind: "error",
              title: list.isFetchNextPageError ? "更多项目加载失败" : "项目列表刷新失败",
              error: list.error,
              actions: [
                {
                  kind: "action",
                  id: list.isFetchNextPageError ? "retry-project-page" : "retry-project-list",
                  label: list.isFetchNextPageError ? "重试加载更多" : "重新同步",
                  intent: "secondary",
                  onSelect: () => {
                    observe(list.isFetchNextPageError ? list.loadMore() : list.retry());
                  }
                }
              ]
            }}
          />
        </div>
      ) : null}

      {continuationFailed ? null : list.hasNextPage ? (
        <button
          className={styles["loadMore"]}
          type="button"
          disabled={list.isFetchingNextPage}
          onClick={() => {
            observe(list.loadMore());
          }}
        >
          {list.isFetchingNextPage ? "正在加载…" : "加载更多"}
        </button>
      ) : (
        <p className={styles["listEnd"]}>已显示当前工作区的全部项目</p>
      )}
    </>
  );
}

export function ProjectsHubView({
  accountAction,
  createController,
  list,
  timeZone
}: Readonly<ProjectsHubViewProps>): React.ReactElement {
  const createPanelRef = useRef<HTMLElement>(null);
  const focusCreatePanel = (): void => {
    const panel = createPanelRef.current;
    if (panel === null) return;
    if (typeof panel.scrollIntoView === "function") {
      panel.scrollIntoView({ behavior: "smooth", block: "start" });
    }
    panel.focus();
  };

  return (
    <main className={styles["page"]}>
      <div className={styles["ambient"]} aria-hidden="true" />
      <header className={styles["header"]}>
        <div>
          <p className={styles["brand"]}>Narrative Maestro</p>
          <h1 className={styles["pageTitle"]}>创作项目</h1>
          <p className={styles["pageLead"]}>从一个清晰的起点，逐步完成灵感、大纲与正文。</p>
        </div>
        {accountAction === undefined ? null : <div className={styles["accountAction"]}>{accountAction}</div>}
      </header>

      <div className={styles["hubGrid"]}>
        <section className={styles["listPanel"]} aria-labelledby="project-list-title">
          <div className={styles["panelHeader"]}>
            <div>
              <p className={styles["panelEyebrow"]}>Workspace</p>
              <h2 className={styles["panelTitle"]} id="project-list-title">
                你的项目
              </h2>
            </div>
            {list.isPending ? null : (
              <span className={styles["projectCount"]} aria-live="polite">
                {list.isRefetching ? "正在同步" : `已加载 ${list.projects.length} 个`}
              </span>
            )}
          </div>
          <div className={styles["listBody"]}>
            <ProjectListRegion list={list} onCreateRequested={focusCreatePanel} timeZone={timeZone} />
          </div>
        </section>

        <section
          className={styles["createPanel"]}
          aria-labelledby="project-create-title"
          ref={createPanelRef}
          tabIndex={-1}
        >
          <p className={styles["panelEyebrow"]}>New story</p>
          <h2 className={styles["panelTitle"]} id="project-create-title">
            创建新项目
          </h2>
          <p className={styles["createLead"]}>选择故事起点与协作方式。项目建立后会直接进入灵感构思。</p>
          <CreateProjectForm controller={createController} />
        </section>
      </div>
    </main>
  );
}

function AuthenticatedProjectsHub({
  accountAction,
  timeZone
}: Readonly<{ accountAction?: React.ReactNode; timeZone: string }>): React.ReactElement {
  const router = useAppRouter();
  const listQuery = useProjectList();
  const createController = useProjectCreate();
  const navigate = useCallback(
    (path: string): void => {
      router.push(path);
    },
    [router]
  );

  const list: ProjectsHubListState = {
    projects: listQuery.projects,
    error: listQuery.error,
    isPending: listQuery.isPending,
    isError: listQuery.isError,
    isRefetching: listQuery.isRefetching,
    isFetchingNextPage: listQuery.isFetchingNextPage,
    isFetchNextPageError: listQuery.isFetchNextPageError,
    hasNextPage: listQuery.hasNextPage,
    retry: () => listQuery.refetch(),
    loadMore: listQuery.loadMore
  };

  return (
    <>
      <ProjectCreateNavigation controller={createController} navigate={navigate} />
      <ProjectsHubView
        accountAction={accountAction}
        createController={createController}
        list={list}
        timeZone={timeZone}
      />
    </>
  );
}

export function ProjectsHub({
  accountAction
}: Readonly<{ accountAction?: React.ReactNode }>): React.ReactElement {
  const auth = useAuthSession();
  if (auth.state.kind !== "authenticated") {
    throw new Error("ProjectsHub 只能在 authenticated AuthGate 内渲染");
  }
  return (
    <AuthenticatedProjectsHub accountAction={accountAction} timeZone={auth.state.session.user.timezone} />
  );
}
