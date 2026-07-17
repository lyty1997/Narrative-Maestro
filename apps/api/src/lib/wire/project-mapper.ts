/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：负责项目领域对象到 API wire DTO 的稳定映射。
 */

/**
 * Project domain↔wire 映射（边界 F6/F7）：ProjectRecord（camelCase，含内部字段）→ ProjectResource（snake_case wire）。
 *
 * 为什么在 apps/api 这层：core service 传输无关、不 import wire DTO（分层 §2）。映射放边界，并把本函数注入
 * 给 service 作幂等 toSnapshot（首次写库的快照与路由出参用同一份 mapper，保证「首次响应」与「重放响应」一致）。
 *
 * 经 schema.parse 兜底（review #8 加固）：① 剔除内部字段（git_repo_path 绝不外露）② Date→ISO 字符串
 * ③ 契约形状校验——任何字段类型/枚举漂移在此 throw，而非把脏快照写进幂等表或发给前端。
 */
import { ProjectResourceSchema, ProjectSummarySchema } from "@narrative-maestro/shared";
import type { ProjectResource, ProjectSummary } from "@narrative-maestro/shared";

import type { ProjectRecord } from "@narrative-maestro/core";

export function projectRecordToResource(project: Readonly<ProjectRecord>): ProjectResource {
  return ProjectResourceSchema.parse({
    id: project.id,
    title: project.title,
    template_id: project.templateId,
    status: project.status,
    guidance_level: project.guidanceLevel,
    auto_advance: project.autoAdvance,
    // 建项目时同事务建仓，仓就绪 ⇔ 项目存在；gitRepoPath 恒非空 → ready。内部 git_repo_path 本身不外露。
    git_repo_ready: project.gitRepoPath.length > 0,
    model_preferences: project.modelPreferences,
    style_config: project.styleConfig,
    monthly_cost_limit_microunits: project.monthlyCostLimitMicrounits,
    currency: project.currency,
    created_at: project.createdAt.toISOString(),
    updated_at: project.updatedAt.toISOString()
  });
}

export function projectRecordToSummary(project: Readonly<ProjectRecord>): ProjectSummary {
  return ProjectSummarySchema.parse({
    id: project.id,
    title: project.title,
    status: project.status,
    updated_at: project.updatedAt.toISOString()
  });
}
