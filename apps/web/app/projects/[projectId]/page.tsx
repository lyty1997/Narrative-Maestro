/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：把 canonical Project 默认入口服务端重定向到固定 Inspiration 模块。
 */

import { notFound, redirect } from "next/navigation.js";

import {
  canonicalizeWorkspaceProjectId,
  projectInspirationPath
} from "../../../src/features/workspace/routes.ts";

export default async function ProjectWorkspaceIndex({
  params
}: Readonly<{ params: Promise<{ projectId: string }> }>): Promise<never> {
  const { projectId: rawProjectId } = await params;
  const projectId = canonicalizeWorkspaceProjectId(rawProjectId);
  if (projectId === null) notFound();
  redirect(projectInspirationPath(projectId));
}
