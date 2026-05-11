import type { GuidanceLevel, ProjectId, ProjectStatus, TenantContext, TenantId } from "./types.ts";

export interface ProjectRecord {
  readonly id: ProjectId;
  readonly tenantId: TenantId;
  readonly title: string;
  readonly status: ProjectStatus;
  readonly guidanceLevel: GuidanceLevel;
  readonly autoAdvance: boolean;
  readonly monthlyCostLimitMicrounits: bigint;
  readonly currency: "CNY";
  readonly createdAt: Date;
  readonly updatedAt: Date;
}

export interface ProjectCreateInput {
  readonly title: string;
  readonly guidanceLevel: GuidanceLevel;
  readonly autoAdvance: boolean;
}

export interface ProjectRepository {
  createProject(ctx: TenantContext, input: ProjectCreateInput): ProjectRecord;
  getProject(ctx: TenantContext, id: ProjectId): ProjectRecord | null;
  listProjects(ctx: TenantContext): ReadonlyArray<ProjectRecord>;
}
