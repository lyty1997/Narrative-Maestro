/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：定义项目仓储接口与数据访问契约。
 */

/**
 * ProjectRepository 边界（§6.2）。只返回 domain record 或 null，不返回 HTTP response。
 * 跨租户读统一返回 null（RLS + service 双保险），不暴露「资源存在但无权访问」。
 * insertProject 不碰 Gitea——跨存储顺序由 ProjectService 负责（§8.1）。
 */
import type { GuidanceLevel, ProjectStatus } from "@narrative-maestro/shared";

import type { Page, PageQuery, ProjectId, TenantId } from "../context.ts";
import type { ProjectRecord } from "../domain/records.ts";

export type ProjectRecordPage = Page<ProjectRecord>;

export interface ProjectListQuery extends PageQuery {
  status?: ProjectStatus;
}

export interface ProjectInsert {
  id: ProjectId;
  tenantId: TenantId;
  title: string;
  templateId: string;
  guidanceLevel: GuidanceLevel;
  autoAdvance: boolean;
  monthlyCostLimitMicrounits: number;
  gitRepoPath: string;
}

export interface ProjectMetadataPatch {
  title?: string;
  guidanceLevel?: GuidanceLevel;
  autoAdvance?: boolean;
  monthlyCostLimitMicrounits?: number;
  modelPreferences?: Readonly<Record<string, unknown>>;
  styleConfig?: Readonly<Record<string, unknown>>;
}

export interface ProjectRepository {
  listProjects(input: ProjectListQuery): Promise<ProjectRecordPage>;
  findProjectById(projectId: ProjectId): Promise<ProjectRecord | null>;
  lockActiveProjectById(projectId: ProjectId, mode: "update" | "share"): Promise<ProjectRecord | null>;
  insertProject(input: ProjectInsert): Promise<ProjectRecord>;
  updateProjectMetadata(projectId: ProjectId, patch: ProjectMetadataPatch): Promise<ProjectRecord | null>;
  softDeleteProject(projectId: ProjectId): Promise<ProjectRecord | null>;
}
