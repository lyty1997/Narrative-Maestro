"use client";
/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：在工作台的同源文档内装配原站页面，不请求 Next 服务端导航或动态 HTML。
 */

import * as React from "react";

import { useAppPathname } from "../../api/navigation.ts";
import { isWorkbench } from "../../api/workbench.ts";
import { ChapterIndex } from "../chapters/chapter-index.tsx";
import { ChapterWorkspace } from "../chapters/chapter-workspace.tsx";
import { ProjectBackups } from "../chapters/project-backups.tsx";
import { InspirationWorkspace, StageAdvanceWorkspace } from "../director/stage-advance-view.tsx";
import { OutlineWorkbench } from "../outline/outline-workbench.tsx";
import { RulesWorkbench } from "../rules/rules-workbench.tsx";
import { canonicalizeWorkspaceProjectId, workspaceModuleFromPathname } from "../workspace/routes.ts";
import { WorkspaceShell } from "../workspace/workspace-shell.tsx";

export function ConnectedProject({ children }: Readonly<{ children: React.ReactNode }>) {
  const path = useAppPathname();
  if (!isWorkbench() || path === "/projects") return children;
  const parts = path.split("/");
  const projectId = canonicalizeWorkspaceProjectId(parts[2]);
  if (!projectId) return children;
  const module = workspaceModuleFromPathname(path, projectId);
  if (!module) return children;
  const chapter = canonicalizeWorkspaceProjectId(parts[4]);
  const pages = {
    inspiration: <InspirationWorkspace localCli />,
    outline: <OutlineWorkbench />,
    rules: <RulesWorkbench />,
    chapters: chapter ? <ChapterWorkspace key={chapter} chapterId={chapter} /> : <ChapterIndex />
  };
  return (
    <StageAdvanceWorkspace key={projectId} projectId={projectId}>
      <WorkspaceShell projectId={projectId} localCli>
        <ProjectBackups projectId={projectId} />
        {pages[module]}
      </WorkspaceShell>
    </StageAdvanceWorkspace>
  );
}
