/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：校验并规范化动态 Project URL，再为业务子页挂载统一 WorkspaceShell。
 */

import { notFound } from "next/navigation.js";
import * as React from "react";

import { ProjectBackups } from "../../../src/features/chapters/project-backups.tsx";
import { StageAdvanceWorkspace } from "../../../src/features/director/stage-advance-view.tsx";
import { canonicalizeWorkspaceProjectId } from "../../../src/features/workspace/routes.ts";
import { WorkspaceShell } from "../../../src/features/workspace/workspace-shell.tsx";
import { showLocalCli } from "../../../src/server/local-cli.ts";

export default async function ProjectWorkspaceLayout({
  children,
  params
}: Readonly<{
  children: React.ReactNode;
  params: Promise<{ projectId: string }>;
}>): Promise<React.ReactElement> {
  const { projectId: rawProjectId } = await params;
  const projectId = canonicalizeWorkspaceProjectId(rawProjectId);
  if (projectId === null) notFound();
  return (
    <StageAdvanceWorkspace projectId={projectId}>
      <WorkspaceShell projectId={projectId} localCli={showLocalCli()}>
        <ProjectBackups projectId={projectId} />
        {children}
      </WorkspaceShell>
    </StageAdvanceWorkspace>
  );
}
