/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：固定 M1 工作台可见模块白名单、canonical Project URL 与当前路由投影。
 */

import { UuidSchema } from "@narrative-maestro/shared";

export const WORKSPACE_MODULES = Object.freeze(["inspiration", "outline", "rules", "chapters"] as const);
export type WorkspaceModule = (typeof WORKSPACE_MODULES)[number];

export interface WorkspaceNavItem {
  readonly module: WorkspaceModule;
  readonly label: string;
  readonly technicalLabel: "INSPIRATION" | "OUTLINE" | "RULES" | "WRITING";
  readonly shortLabel: string;
}

/** 固定白名单不消费 feature flags；新增入口必须先更新前端真相源。 */
export const WORKSPACE_NAV_ITEMS: readonly WorkspaceNavItem[] = Object.freeze([
  Object.freeze({
    module: "inspiration",
    label: "灵感构思",
    technicalLabel: "INSPIRATION",
    shortLabel: "灵"
  }),
  Object.freeze({
    module: "outline",
    label: "大纲规划",
    technicalLabel: "OUTLINE",
    shortLabel: "纲"
  }),
  Object.freeze({
    module: "rules",
    label: "章节安排",
    technicalLabel: "RULES",
    shortLabel: "排"
  }),
  Object.freeze({
    module: "chapters",
    label: "章节创作",
    technicalLabel: "WRITING",
    shortLabel: "章"
  })
]);

export type WorkspaceRouteContractFailure = "invalid_project_id" | "unknown_workspace_module";

export class WorkspaceRouteContractError extends Error {
  override readonly name = "WorkspaceRouteContractError";
  readonly reason: WorkspaceRouteContractFailure;

  constructor(reason: WorkspaceRouteContractFailure, message: string) {
    super(message);
    this.reason = reason;
  }
}

/** PostgreSQL UUID 回包是 lowercase；URL 边界先规范化，避免同一项目形成两份 query cache。 */
export function canonicalizeWorkspaceProjectId(rawProjectId: unknown): string | null {
  const result = UuidSchema.safeParse(rawProjectId);
  return result.success ? result.data.toLowerCase() : null;
}

function requireProjectId(projectId: string): string {
  const canonicalProjectId = canonicalizeWorkspaceProjectId(projectId);
  if (canonicalProjectId === null) {
    throw new WorkspaceRouteContractError(
      "invalid_project_id",
      "Workspace path builder 只接受合法 project UUID"
    );
  }
  return canonicalProjectId;
}

function isWorkspaceModule(value: unknown): value is WorkspaceModule {
  return WORKSPACE_MODULES.some((module) => module === value);
}

export function workspaceProjectPath(projectId: string): string {
  return `/projects/${encodeURIComponent(requireProjectId(projectId))}`;
}

export function workspaceModulePath(projectId: string, module: WorkspaceModule): string {
  if (!isWorkspaceModule(module)) {
    throw new WorkspaceRouteContractError(
      "unknown_workspace_module",
      "Workspace module 必须来自 M1 固定可见白名单"
    );
  }
  return `${workspaceProjectPath(projectId)}/${module}`;
}

export function projectInspirationPath(projectId: string): string {
  return workspaceModulePath(projectId, "inspiration");
}

/** 详情路径仅接受服务端 Chapter UUID，不接受任意 URL 或路径片段。 */
export function chapterDetailPath(projectId: string, chapterId: string): string {
  const canonicalChapterId = UuidSchema.parse(chapterId).toLowerCase();
  return `${workspaceModulePath(projectId, "chapters")}/${encodeURIComponent(canonicalChapterId)}`;
}

/**
 * URL 是 active module 的唯一来源；project status 不参与该投影。
 * Chapters 详情仍归 WRITING 模块，其它模块只接受精确单段路径。
 */
export function workspaceModuleFromPathname(pathname: unknown, projectId: string): WorkspaceModule | null {
  const canonicalProjectId = requireProjectId(projectId);
  if (typeof pathname !== "string" || pathname.length === 0) return null;

  const segments = pathname.split("/");
  if (segments.at(-1) === "") segments.pop();
  if (segments.length < 4 || segments[0] !== "" || segments[1] !== "projects") return null;

  const pathProjectId = canonicalizeWorkspaceProjectId(segments[2]);
  if (pathProjectId !== canonicalProjectId) return null;
  const module = segments[3];
  if (!isWorkspaceModule(module)) return null;

  const nestedSegments = segments.slice(4);
  if (nestedSegments.some((segment) => segment.length === 0)) return null;
  if (module !== "chapters") return nestedSegments.length === 0 ? module : null;
  if (nestedSegments.length === 0) return module;
  return nestedSegments.length === 1 && canonicalizeWorkspaceProjectId(nestedSegments[0]) !== null
    ? module
    : null;
}
