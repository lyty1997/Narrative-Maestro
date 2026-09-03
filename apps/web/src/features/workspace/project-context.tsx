"use client";

/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：向工作台业务子树只读发布已通过 URL 身份校验的权威 ProjectResource。
 */

import * as React from "react";
import { createContext, useContext } from "react";

import type { ProjectResource } from "@narrative-maestro/shared";

const WorkspaceProjectContext = createContext<Readonly<ProjectResource> | undefined>(undefined);

export function WorkspaceProjectProvider({
  children,
  project
}: Readonly<{
  children: React.ReactNode;
  project: Readonly<ProjectResource>;
}>): React.ReactElement {
  return <WorkspaceProjectContext.Provider value={project}>{children}</WorkspaceProjectContext.Provider>;
}

export function useWorkspaceProject(): Readonly<ProjectResource> {
  const project = useContext(WorkspaceProjectContext);
  if (project === undefined) {
    throw new Error("useWorkspaceProject 必须在已通过 Project detail 准入的 WorkspaceShell 内调用");
  }
  return project;
}
