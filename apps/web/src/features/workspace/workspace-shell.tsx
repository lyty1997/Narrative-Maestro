"use client";

/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：装配 Project detail 准入、固定模块导航与服务端权威阶段的稳定工作台外壳。
 */

import { WorkspaceLink as Link } from "../../ui/workspace-link.tsx";
import * as React from "react";
import { useCallback, useEffect, useMemo, useState } from "react";

import type { ProjectResource } from "@narrative-maestro/shared";

import { presentApiError } from "../../api/errors.ts";
import { useAppPathname, useAppRouter } from "../../api/navigation.ts";
import { presentProjectStatus } from "../../api/statuses.ts";
import { useWorkspaceUiStore } from "../../stores/workspace-ui-store.ts";
import { AppState } from "../../ui/app-state.tsx";
import { LogoutButton } from "../auth/components.tsx";
import { LocalCliContext } from "../cli/local-context.ts";
import { ExternalAssistant } from "../cli/external-assistant.tsx";
import {
  WorkspaceActivityPublisherProvider,
  type WorkspaceActivityPresentation,
  type WorkspaceActivityPublisher
} from "./activity-context.tsx";
import { ProjectDetailContractError } from "./api.ts";
import { WorkspaceProjectProvider } from "./project-context.tsx";
import {
  WORKSPACE_NAV_ITEMS,
  WorkspaceRouteContractError,
  canonicalizeWorkspaceProjectId,
  workspaceModuleFromPathname,
  workspaceModulePath,
  type WorkspaceModule
} from "./routes.ts";
import { useProjectDetail } from "./use-project-detail.ts";
import styles from "./workspace-shell.module.css";

const moduleHelp: Record<WorkspaceModule, string> = {
  inspiration: "和 Director 聊故事",
  outline: "梳理故事脉络",
  rules: "安排每章写什么",
  chapters: "写作、修改与审核"
};

export interface WorkspaceActivitySlots {
  readonly generationStatus?: React.ReactNode;
  readonly recentSaveStatus?: React.ReactNode;
}

export interface WorkspaceShellViewProps extends WorkspaceActivitySlots {
  readonly accountAction?: React.ReactNode;
  readonly children: React.ReactNode;
  readonly onToggleSidebar: () => void;
  readonly pathname: string;
  readonly project: Readonly<ProjectResource>;
  readonly sidebarCollapsed: boolean;
}

export interface WorkspaceProjectQuerySnapshot {
  readonly error: unknown;
  readonly isError: boolean;
  readonly isPending: boolean;
  readonly isSuccess: boolean;
  readonly project: Readonly<ProjectResource> | null;
  readonly refetch: () => Promise<unknown>;
}

interface WorkspaceProjectBoundaryProps extends WorkspaceActivitySlots {
  readonly accountAction?: React.ReactNode;
  readonly children: React.ReactNode;
  readonly onBackToProjects: () => void;
  readonly onToggleSidebar: () => void;
  readonly pathname: string;
  readonly projectId: string;
  readonly query: WorkspaceProjectQuerySnapshot;
  readonly sidebarCollapsed: boolean;
}

type WorkspaceShellScaffoldState =
  | Readonly<{ kind: "loading"; projectId: string }>
  | Readonly<{ kind: "ready"; project: Readonly<ProjectResource> }>;

interface WorkspaceShellScaffoldProps extends WorkspaceActivitySlots {
  readonly accountAction?: React.ReactNode;
  readonly children?: React.ReactNode;
  readonly onToggleSidebar: () => void;
  readonly pathname: string;
  readonly sidebarCollapsed: boolean;
  readonly state: WorkspaceShellScaffoldState;
}

interface WorkspaceActivityRegistration {
  readonly id: symbol;
  readonly presentation: WorkspaceActivityPresentation;
  readonly routeIdentity: string;
}

class WorkspaceShellStateError extends Error {
  override readonly name = "WorkspaceShellStateError";
}

function observe(operation: Promise<unknown>): void {
  void operation.catch(() => undefined);
}

function projectFailureKind(error: unknown): "not_found" | "unauthorized" | "error" {
  const presentation = presentApiError(error);
  if (
    presentation.kind === "api_error" &&
    presentation.errorCode === "project.not_found" &&
    presentation.httpStatus === 404
  ) {
    return "not_found";
  }
  if (
    presentation.kind === "api_error" &&
    presentation.errorCode === "auth.session_expired" &&
    presentation.httpStatus === 401
  ) {
    return "unauthorized";
  }
  return "error";
}

function requireCanonicalShellProjectId(projectId: string): string {
  const canonicalProjectId = canonicalizeWorkspaceProjectId(projectId);
  if (canonicalProjectId === null || canonicalProjectId !== projectId) {
    throw new WorkspaceRouteContractError(
      "invalid_project_id",
      "WorkspaceShell 只接受 layout 规范化后的 lowercase project UUID"
    );
  }
  return canonicalProjectId;
}

function WorkspaceStatePage({ children }: Readonly<{ children: React.ReactNode }>): React.ReactElement {
  return <main className={styles["statePage"]}>{children}</main>;
}

function WorkspaceShellScaffold({
  accountAction,
  children,
  generationStatus,
  onToggleSidebar,
  pathname,
  recentSaveStatus,
  sidebarCollapsed,
  state
}: Readonly<WorkspaceShellScaffoldProps>): React.ReactElement {
  const loading = state.kind === "loading";
  const routeProjectId = state.kind === "ready" ? state.project.id : state.projectId;
  const project = state.kind === "ready" ? state.project : null;
  const currentModule = project === null ? null : workspaceModuleFromPathname(pathname, project.id);
  const currentNavItem = WORKSPACE_NAV_ITEMS.find((item) => item.module === currentModule);
  const projectStatus = project === null ? null : presentProjectStatus(project.status);
  const routeIdentity = `${routeProjectId}:${pathname}`;
  const [activityRegistration, setActivityRegistration] = useState<WorkspaceActivityRegistration | null>(
    null
  );
  const activityPublisher = useMemo<WorkspaceActivityPublisher>(
    () =>
      Object.freeze({
        register(presentation: WorkspaceActivityPresentation): () => void {
          const registration = Object.freeze({
            id: Symbol("workspace-activity-registration"),
            presentation,
            routeIdentity
          });
          setActivityRegistration(registration);
          return () => {
            setActivityRegistration((current) => (current?.id === registration.id ? null : current));
          };
        }
      }),
    [routeIdentity]
  );
  const registeredActivity =
    activityRegistration?.routeIdentity === routeIdentity ? activityRegistration.presentation : undefined;
  const displayedRecentSaveStatus =
    registeredActivity === undefined ? recentSaveStatus : registeredActivity.recentSaveStatus;
  const displayedGenerationStatus =
    registeredActivity === undefined ? generationStatus : registeredActivity.generationStatus;

  return (
    <WorkspaceActivityPublisherProvider publisher={activityPublisher}>
      <div
        aria-busy={loading ? "true" : undefined}
        className={styles["shell"]}
        data-sidebar-collapsed={sidebarCollapsed ? "true" : "false"}
        data-workspace-shell-state={state.kind}
      >
        <aside
          aria-hidden={loading ? "true" : undefined}
          aria-label={loading ? undefined : "项目工作台导航"}
          className={styles["sidebar"]}
        >
          <div className={styles["sidebarHeader"]}>
            {loading ? (
              <div className={styles["brandLink"]}>
                <span className={styles["brandMark"]}>NM</span>
                <span className={styles["brandCopy"]}>
                  <span className={`${styles["loadingBlock"]} ${styles["loadingBrandPrimary"]}`} />
                  <span className={`${styles["loadingBlock"]} ${styles["loadingBrandSecondary"]}`} />
                </span>
              </div>
            ) : (
              <Link className={styles["brandLink"]} href="/projects" aria-label="返回项目列表">
                <span className={styles["brandMark"]} aria-hidden="true">
                  NM
                </span>
                <span className={styles["brandCopy"]}>
                  <strong>Narrative</strong>
                  <span>Maestro</span>
                </span>
              </Link>
            )}
            {loading ? (
              <span className={`${styles["collapseButton"]} ${styles["loadingBlock"]}`} />
            ) : (
              <button
                aria-controls="workspace-module-navigation"
                aria-expanded={!sidebarCollapsed}
                aria-label={sidebarCollapsed ? "展开工作台导航" : "收起工作台导航"}
                className={styles["collapseButton"]}
                type="button"
                onClick={onToggleSidebar}
              >
                <span aria-hidden="true">{sidebarCollapsed ? "›" : "‹"}</span>
              </button>
            )}
          </div>

          <nav
            aria-hidden={loading ? "true" : undefined}
            aria-label={loading ? undefined : "创作模块"}
            className={styles["moduleNavigation"]}
            id="workspace-module-navigation"
          >
            <p className={styles["navigationEyebrow"]}>创作流程</p>
            <ul className={styles["navigationList"]}>
              {WORKSPACE_NAV_ITEMS.map((item) => {
                const active = item.module === currentModule;
                return (
                  <li key={item.module}>
                    {project === null ? (
                      <div className={styles["navigationLink"]}>
                        <span className={`${styles["navigationMark"]} ${styles["loadingBlock"]}`} />
                        <span className={styles["navigationCopy"]}>
                          <span
                            className={`${styles["loadingBlock"]} ${styles["loadingNavigationPrimary"]}`}
                          />
                          <span
                            className={`${styles["loadingBlock"]} ${styles["loadingNavigationSecondary"]}`}
                          />
                        </span>
                      </div>
                    ) : (
                      <Link
                        aria-current={active ? "page" : undefined}
                        aria-label={item.label}
                        aria-description={moduleHelp[item.module]}
                        className={styles["navigationLink"]}
                        data-workspace-module={item.module}
                        href={workspaceModulePath(project.id, item.module)}
                      >
                        <span className={styles["navigationMark"]} aria-hidden="true">
                          {item.shortLabel}
                        </span>
                        <span className={styles["navigationCopy"]}>
                          <strong>{item.label}</strong>
                          <span>{moduleHelp[item.module]}</span>
                        </span>
                      </Link>
                    )}
                  </li>
                );
              })}
            </ul>
          </nav>

          <div className={styles["sidebarFooter"]}>
            {loading ? (
              <>
                <span className={`${styles["sidebarFooterMark"]} ${styles["loadingBlock"]}`} />
                <span
                  className={`${styles["sidebarFooterCopy"]} ${styles["loadingBlock"]} ${styles["loadingFooterCopy"]}`}
                />
              </>
            ) : (
              <>
                <span className={styles["sidebarFooterMark"]} aria-hidden="true">
                  书
                </span>
                <Link href="/projects" className={styles["sidebarFooterCopy"]}>
                  返回项目列表
                </Link>
              </>
            )}
          </div>
        </aside>

        <div className={styles["workspace"]}>
          <header aria-hidden={loading ? "true" : undefined} className={styles["topbar"]}>
            <div className={styles["titleGroup"]}>
              <p className={styles["moduleEyebrow"]}>
                {loading ? (
                  <span className={`${styles["loadingBlock"]} ${styles["loadingEyebrow"]}`} />
                ) : (
                  // 当前组合根只装配示例模型。接入真实模型时需随能力一起更新此提示。
                  "试用版 · AI 回复、起草和审核使用示例"
                )}
              </p>
              <h1 className={styles["projectTitle"]}>
                {project === null ? (
                  <span className={`${styles["loadingBlock"]} ${styles["loadingTitle"]}`} />
                ) : (
                  project.title
                )}
              </h1>
            </div>
            <div className={styles["topbarActions"]}>
              <div className={styles["stageSummary"]}>
                <span>
                  {loading ? (
                    <span className={`${styles["loadingBlock"]} ${styles["loadingStageLabel"]}`} />
                  ) : (
                    "作品阶段"
                  )}
                </span>
                <strong
                  className={loading ? `${styles["loadingBlock"]} ${styles["loadingStageValue"]}` : undefined}
                  data-project-status={project?.status}
                  data-tone={projectStatus?.tone}
                >
                  {projectStatus?.label}
                </strong>
              </div>
              {accountAction === undefined ? null : (
                <div className={styles["accountAction"]}>
                  {loading ? (
                    <span
                      className={`${styles["loadingBlock"]} ${styles["loadingAccountAction"]}`}
                      data-workspace-loading-slot="account-action"
                    />
                  ) : (
                    accountAction
                  )}
                </div>
              )}
            </div>
          </header>

          <dl
            aria-hidden={loading ? "true" : undefined}
            aria-label={loading ? undefined : "工作台活动状态"}
            className={styles["activityBar"]}
          >
            <div>
              <dt>最近保存</dt>
              <dd aria-live={loading ? undefined : "polite"}>
                {loading ? (
                  <span className={`${styles["loadingBlock"]} ${styles["loadingActivityValue"]}`} />
                ) : (
                  (displayedRecentSaveStatus ?? "—")
                )}
              </dd>
            </div>
            <div>
              <dt>生成状态</dt>
              <dd aria-live={loading ? undefined : "polite"}>
                {loading ? (
                  <span className={`${styles["loadingBlock"]} ${styles["loadingActivityValue"]}`} />
                ) : (
                  (displayedGenerationStatus ?? "—")
                )}
              </dd>
            </div>
            <div>
              <dt>当前模块</dt>
              <dd>
                {loading ? (
                  <span className={`${styles["loadingBlock"]} ${styles["loadingActivityValue"]}`} />
                ) : (
                  (currentNavItem?.label ?? "未识别入口")
                )}
              </dd>
            </div>
          </dl>

          <main className={styles["mainContent"]}>
            {project === null ? (
              <AppState
                model={{
                  kind: "loading",
                  title: "正在打开项目工作台",
                  description: "正在读取当前项目的权威标题与阶段。",
                  skeletonRows: 3
                }}
              />
            ) : currentModule === null ? (
              <AppState
                model={{
                  kind: "not_found",
                  title: "找不到该工作台入口",
                  description: "当前地址不属于 M1 已注册的创作模块。",
                  actions: []
                }}
              />
            ) : (
              <WorkspaceProjectProvider project={project}>{children}</WorkspaceProjectProvider>
            )}
          </main>
        </div>
      </div>
    </WorkspaceActivityPublisherProvider>
  );
}

export function WorkspaceShellView({
  accountAction,
  children,
  generationStatus,
  onToggleSidebar,
  pathname,
  project,
  recentSaveStatus,
  sidebarCollapsed
}: Readonly<WorkspaceShellViewProps>): React.ReactElement {
  return (
    <WorkspaceShellScaffold
      accountAction={accountAction}
      generationStatus={generationStatus}
      onToggleSidebar={onToggleSidebar}
      pathname={pathname}
      recentSaveStatus={recentSaveStatus}
      sidebarCollapsed={sidebarCollapsed}
      state={{ kind: "ready", project }}
    >
      {children}
    </WorkspaceShellScaffold>
  );
}

export function WorkspaceProjectBoundary({
  accountAction,
  children,
  generationStatus,
  onBackToProjects,
  onToggleSidebar,
  pathname,
  projectId,
  query,
  recentSaveStatus,
  sidebarCollapsed
}: Readonly<WorkspaceProjectBoundaryProps>): React.ReactElement {
  if (query.isPending) {
    return (
      <WorkspaceShellScaffold
        accountAction={accountAction}
        generationStatus={generationStatus}
        onToggleSidebar={onToggleSidebar}
        pathname={pathname}
        recentSaveStatus={recentSaveStatus}
        sidebarCollapsed={sidebarCollapsed}
        state={{ kind: "loading", projectId }}
      />
    );
  }

  if (query.isError) {
    const failureKind = projectFailureKind(query.error);
    if (failureKind === "not_found") {
      return (
        <WorkspaceStatePage>
          <AppState
            model={{
              kind: "not_found",
              title: "找不到该项目",
              description: "项目可能已删除，或不属于当前工作区。",
              actions: [
                {
                  kind: "action",
                  id: "back-to-projects",
                  label: "返回项目列表",
                  intent: "primary",
                  onSelect: onBackToProjects
                }
              ]
            }}
          />
        </WorkspaceStatePage>
      );
    }
    if (failureKind === "unauthorized") {
      return (
        <WorkspaceStatePage>
          <AppState
            model={{
              kind: "unauthorized",
              title: "登录状态已失效",
              description: "正在隔离旧项目数据并转到登录页。",
              actions: []
            }}
          />
        </WorkspaceStatePage>
      );
    }
    return (
      <WorkspaceStatePage>
        <AppState
          model={{
            kind: "error",
            title: "项目工作台加载失败",
            error: query.error,
            actions: [
              {
                kind: "action",
                id: "retry-project-detail",
                label: "重新加载",
                intent: "primary",
                onSelect: () => {
                  observe(query.refetch());
                }
              }
            ]
          }}
        />
      </WorkspaceStatePage>
    );
  }

  const project = query.project;
  if (!query.isSuccess || project === null) {
    return (
      <WorkspaceStatePage>
        <AppState
          model={{
            kind: "error",
            title: "项目工作台状态异常",
            error: new WorkspaceShellStateError("Project detail query 未提供可发布的成功资源"),
            actions: []
          }}
        />
      </WorkspaceStatePage>
    );
  }

  if (project.id !== projectId) {
    return (
      <WorkspaceStatePage>
        <AppState
          model={{
            kind: "error",
            title: "项目工作台身份异常",
            error: new ProjectDetailContractError(
              "project_id_mismatch",
              "Project detail query 发布了其它 URL 身份的项目"
            ),
            actions: []
          }}
        />
      </WorkspaceStatePage>
    );
  }

  return (
    <WorkspaceShellScaffold
      accountAction={accountAction}
      generationStatus={generationStatus}
      onToggleSidebar={onToggleSidebar}
      pathname={pathname}
      recentSaveStatus={recentSaveStatus}
      sidebarCollapsed={sidebarCollapsed}
      state={{ kind: "ready", project }}
    >
      {children}
    </WorkspaceShellScaffold>
  );
}

export function WorkspaceShell({
  children,
  localCli = false,
  projectId
}: Readonly<{ children: React.ReactNode; projectId: string; localCli?: boolean }>): React.ReactElement {
  const canonicalProjectId = requireCanonicalShellProjectId(projectId);
  const query = useProjectDetail(canonicalProjectId);
  const pathname = useAppPathname();
  const router = useAppRouter();
  const sidebarCollapsed = useWorkspaceUiStore((state) => state.sidebarCollapsed);
  const setSidebarCollapsed = useWorkspaceUiStore((state) => state.setSidebarCollapsed);
  const setLastViewedWorkspaceTab = useWorkspaceUiStore((state) => state.setLastViewedWorkspaceTab);
  const currentModule: WorkspaceModule | null = workspaceModuleFromPathname(pathname, canonicalProjectId);

  useEffect(() => {
    if (currentModule !== null) setLastViewedWorkspaceTab(currentModule);
  }, [currentModule, setLastViewedWorkspaceTab]);

  const toggleSidebar = useCallback((): void => {
    setSidebarCollapsed(!sidebarCollapsed);
  }, [setSidebarCollapsed, sidebarCollapsed]);
  const backToProjects = useCallback((): void => {
    router.push("/projects");
  }, [router]);

  return (
    <WorkspaceProjectBoundary
      accountAction={
        localCli && query.project?.id === canonicalProjectId ? (
          <div className={styles["localActions"]}>
            <ExternalAssistant key={canonicalProjectId} project={query.project} />
            <LogoutButton />
          </div>
        ) : (
          <LogoutButton />
        )
      }
      onBackToProjects={backToProjects}
      onToggleSidebar={toggleSidebar}
      pathname={pathname}
      projectId={canonicalProjectId}
      query={query}
      sidebarCollapsed={sidebarCollapsed}
    >
      <LocalCliContext.Provider value={localCli}>{children}</LocalCliContext.Provider>
    </WorkspaceProjectBoundary>
  );
}
