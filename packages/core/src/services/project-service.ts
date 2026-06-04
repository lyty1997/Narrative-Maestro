/**
 * ProjectService facade（§8.1）。入参/出参均为 domain；wire↔domain 映射在 apps/api 边界（F6/F7）。
 * 幂等状态机由 withIdempotentUnitOfWork 承担，本接口方法不手动 begin/mark（§7.2 职责切分）。
 */
import type { CommandContext, ProjectId, RequestContext, TenantContext } from "../context.ts";
import type { CreateProjectCommand } from "../domain/commands.ts";
import type { ProjectRecord } from "../domain/records.ts";

export interface ProjectService {
  // 创建项目：生成 project_id + git_repo_path → Gitea createRepo（跨存储）→ UoW 回调内写 projects + append project.created。
  createProject(
    ctx: TenantContext,
    requestContext: RequestContext,
    command: CreateProjectCommand,
    opts: CommandContext
  ): Promise<ProjectRecord>;

  // 读：跨租户资源按不存在处理——Repository 返回 null，service 映射为 project.not_found（§6.1 / §10）。
  getProject(ctx: TenantContext, projectId: ProjectId): Promise<ProjectRecord>;
}
