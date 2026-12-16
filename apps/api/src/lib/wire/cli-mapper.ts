/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：白名单映射可披露的配对范围，不将问题、会话摘要、配对码或原文交给状态接口。
 */

import type { CliGrantRecord } from "@narrative-maestro/core";
import { CliGrantSchema, type CliGrant } from "@narrative-maestro/shared";
export function grantResource(grant: CliGrantRecord): CliGrant {
  return CliGrantSchema.parse({
    scope: "project",
    grant_id: grant.id,
    project_id: grant.projectId,
    title: grant.title,
    chapter_id: grant.chapterId,
    materials: grant.materials,
    allow: grant.allow,
    state: grant.state,
    created_at: grant.createdAt.toISOString(),
    expires_at: grant.expiresAt.toISOString(),
    basis_id: grant.basisId
  });
}
