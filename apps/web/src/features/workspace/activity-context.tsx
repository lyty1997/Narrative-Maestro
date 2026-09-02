"use client";

/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：允许当前业务子页向 WorkspaceShell 注册 UI-only 保存/生成状态，并随生命周期撤销。
 */

import * as React from "react";
import { createContext, useContext, useEffect } from "react";

export interface WorkspaceActivityPresentation {
  readonly generationStatus: React.ReactNode | undefined;
  readonly recentSaveStatus: React.ReactNode | undefined;
}

export interface WorkspaceActivityPublisher {
  readonly register: (presentation: WorkspaceActivityPresentation) => () => void;
}

const WorkspaceActivityPublisherContext = createContext<WorkspaceActivityPublisher | undefined>(undefined);

function requireActivityPublisher(
  publisher: WorkspaceActivityPublisher | undefined
): WorkspaceActivityPublisher {
  if (publisher === undefined) {
    throw new Error("useWorkspaceActivityStatus 必须在 WorkspaceShell 业务子树内调用");
  }
  return publisher;
}

export function WorkspaceActivityPublisherProvider({
  children,
  publisher
}: Readonly<{
  children: React.ReactNode;
  publisher: WorkspaceActivityPublisher;
}>): React.ReactElement {
  return (
    <WorkspaceActivityPublisherContext.Provider value={publisher}>
      {children}
    </WorkspaceActivityPublisherContext.Provider>
  );
}

/**
 * status 只是子页已验证业务状态的展示投影，不进入 Zustand，也不取得 ProjectResource 写权限。
 * effect cleanup 保证 route child 卸载后不会把旧项目/旧模块状态留在顶部。
 */
export function useWorkspaceActivityStatus({
  generationStatus,
  recentSaveStatus
}: Readonly<{
  generationStatus?: React.ReactNode;
  recentSaveStatus?: React.ReactNode;
}>): void {
  const publisher = requireActivityPublisher(useContext(WorkspaceActivityPublisherContext));

  useEffect(
    () =>
      publisher.register(
        Object.freeze({
          generationStatus,
          recentSaveStatus
        })
      ),
    [generationStatus, publisher, recentSaveStatus]
  );
}
