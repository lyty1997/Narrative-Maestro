"use client";

/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：在工作台项目边界之外持有阶段决策，并在对话挂载位呈现显式操作。
 */

import { useQueryClient, type QueryClient } from "@tanstack/react-query";
import * as React from "react";
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useRef,
  useState,
  useSyncExternalStore
} from "react";

import { presentApiError } from "../../api/errors.ts";
import { ErrorReferences } from "../../ui/app-error-state.tsx";
import { useAppPathname, useAppRouter } from "../../api/navigation.ts";
import { useWorkspaceProject } from "../workspace/project-context.tsx";
import { workspaceModuleFromPathname, workspaceModulePath } from "../workspace/routes.ts";
import { useProjectDetail, type ProjectDetailQueryResult } from "../workspace/use-project-detail.ts";
import type { DirectorStageReadiness } from "./chat-model.ts";
import { InspirationChat } from "./director-chat.tsx";
import {
  EMPTY_STAGE_ADVANCE_SNAPSHOT,
  isAtOrBeyondOutline,
  type StageAdvanceController,
  type StageAdvanceSnapshot
} from "./stage-advance-controller.ts";
import { acquireStageAdvanceOwner } from "./stage-advance-owner.ts";
import styles from "./stage-advance.module.css";

interface Binding {
  readonly client: QueryClient;
  readonly projectId: string;
  readonly controller: StageAdvanceController;
}

interface StageAdvanceValue {
  readonly controller: StageAdvanceController | null;
  readonly snapshot: StageAdvanceSnapshot;
}

const StageAdvanceContext = createContext<StageAdvanceValue>({
  controller: null,
  snapshot: EMPTY_STAGE_ADVANCE_SNAPSHOT
});
const empty = (): StageAdvanceSnapshot => EMPTY_STAGE_ADVANCE_SNAPSHOT;
const noSubscription = (): (() => void) => () => undefined;

export function StageAdvanceProvider({
  children,
  projectId,
  active,
  projectQuery
}: Readonly<{
  children: React.ReactNode;
  projectId: string;
  active: boolean;
  projectQuery: ProjectDetailQueryResult;
}>): React.ReactElement {
  const client = useQueryClient();
  const router = useAppRouter();
  const [binding, setBinding] = useState<Binding | null>(null);
  const navigated = useRef<string | null>(null);

  useEffect(() => {
    if (!active) return;
    const owner = acquireStageAdvanceOwner(client, projectId);
    setBinding({ client, projectId, controller: owner.controller });
    return owner.release;
  }, [active, client, projectId]);

  const controller =
    active && binding?.client === client && binding.projectId === projectId ? binding.controller : null;
  const subscribe = useCallback(
    (listener: () => void) => (controller ? controller.subscribe(listener) : noSubscription()),
    [controller]
  );
  const read = useCallback(() => controller?.getSnapshot() ?? empty(), [controller]);
  const snapshot = useSyncExternalStore(subscribe, read, empty);

  useEffect(() => {
    if (controller && projectQuery.isSuccess && projectQuery.project) {
      controller.observeProject(projectQuery.project);
    }
  }, [controller, projectQuery.isSuccess, projectQuery.project, snapshot.phase]);

  useEffect(() => {
    const operation = snapshot.operation;
    if (
      active &&
      controller &&
      snapshot.phase === "reached" &&
      operation &&
      projectQuery.isSuccess &&
      projectQuery.project?.id === projectId &&
      isAtOrBeyondOutline(projectQuery.project.status) &&
      navigated.current !== operation.key
    ) {
      navigated.current = operation.key;
      router.push(workspaceModulePath(projectId, "outline"));
    }
  }, [active, controller, projectId, projectQuery.isSuccess, projectQuery.project, router, snapshot]);

  const blocked =
    projectQuery.isError &&
    controller &&
    ["submitting", "reading", "unknown", "retryable", "refresh_failed"].includes(snapshot.phase);
  const waiting = snapshot.phase === "submitting" || snapshot.phase === "reading";

  return (
    <StageAdvanceContext.Provider value={{ controller, snapshot }}>
      {blocked ? (
        <div
          aria-live="polite"
          className={`${styles["recovery"]} ${waiting ? styles["recoveryPending"] : ""}`}
        >
          {waiting ? (
            <>
              <span>{snapshot.phase === "submitting" ? "正在进入大纲规划…" : "正在查看创作进度…"}</span>
              <button
                className={styles["recoveryStop"]}
                type="button"
                onClick={() => {
                  controller.suspend(false);
                }}
              >
                停止等待
              </button>
            </>
          ) : (
            <>
              <span>
                {snapshot.confirmed ? "已进入大纲规划，请刷新页面。" : "暂时无法确认是否已进入大纲规划。"}
              </span>
              <button
                className={styles["recoveryStop"]}
                type="button"
                onClick={() => {
                  void controller.continue(false).catch(() => undefined);
                }}
              >
                重新确认阶段
              </button>
            </>
          )}
        </div>
      ) : null}
      <div style={{ display: blocked && waiting ? "none" : "contents" }}>{children}</div>
    </StageAdvanceContext.Provider>
  );
}

/** 由路由组合业务 owner 与工作台；两者共享同一个项目查询，不把写命令放进 Shell。 */
export function StageAdvanceWorkspace({
  children,
  projectId
}: Readonly<{ children: React.ReactNode; projectId: string }>): React.ReactElement {
  const pathname = useAppPathname();
  const projectQuery = useProjectDetail(projectId);
  return (
    <StageAdvanceProvider
      active={workspaceModuleFromPathname(pathname, projectId) === "inspiration"}
      projectId={projectId}
      projectQuery={projectQuery}
    >
      {children}
    </StageAdvanceProvider>
  );
}

export function StageAdvanceAction({
  readiness
}: Readonly<{ readiness: DirectorStageReadiness }>): React.ReactElement {
  const { controller, snapshot } = useContext(StageAdvanceContext);
  const project = useWorkspaceProject();
  const allowed =
    project.status === "INSPIRATION" && readiness.hasSuccessfulPair && !readiness.mainTurnPending;
  const busy = snapshot.phase === "submitting" || snapshot.phase === "reading";
  const continuing = ["unknown", "retryable", "refresh_failed"].includes(snapshot.phase);
  const error = snapshot.error ?? snapshot.readError;
  const presentation = error ? presentApiError(error) : null;
  const invoke = (): void => {
    if (!controller) return;
    const pending = continuing ? controller.continue(allowed) : controller.start(allowed);
    void pending.catch(() => undefined);
  };

  return (
    <div className={styles["decision"]}>
      <button
        className={styles["button"]}
        disabled={!controller || busy || snapshot.phase === "reached" || (!allowed && !snapshot.confirmed)}
        type="button"
        onClick={invoke}
      >
        {busy ? "正在确认阶段…" : continuing ? "继续确认阶段" : "进入大纲阶段"}
      </button>
      {busy && controller ? (
        <button
          className={styles["stop"]}
          type="button"
          onClick={() => {
            controller.suspend(snapshot.phase !== "reading");
          }}
        >
          停止等待
        </button>
      ) : null}
      {!allowed && !continuing && !busy && project.status === "INSPIRATION" ? (
        <p>先和 Director 聊一轮，等回复完成后就能进入大纲规划。</p>
      ) : null}
      {snapshot.phase === "unknown" ? (
        <p role="status">还不确定是否已进入大纲规划，请点「继续确认阶段」。</p>
      ) : null}
      {snapshot.phase === "retryable" ? <p role="status">等 Director 回复后再试。</p> : null}
      {snapshot.phase === "refresh_failed" ? <p role="status">已进入大纲规划。请刷新页面查看。</p> : null}
      {presentation ? (
        <div role="alert">
          {presentation.message}
          <ErrorReferences references={presentation.references} />
        </div>
      ) : null}
    </div>
  );
}

export function InspirationWorkspace({ localCli = false }: { localCli?: boolean } = {}): React.ReactElement {
  return (
    <InspirationChat
      localCli={localCli}
      stageSlot={(readiness) => <StageAdvanceAction readiness={readiness} />}
    />
  );
}
