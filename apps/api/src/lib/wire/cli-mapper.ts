/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：白名单映射可披露的配对范围，不将问题、会话摘要、配对码或原文交给状态接口。
 */

import type { CliGrantRecord, CliReceiptRecord, CliCatalogRecord, CliBook } from "@narrative-maestro/core";
import {
  CliCatalogGrantSchema,
  CliProjectSchema,
  type CliCatalogGrant,
  type CliProject,
  CliGrantSchema,
  type CliGrant,
  CliContributionReceiptSchema,
  type CliContributionReceipt
} from "@narrative-maestro/shared";

export function catalogResource(record: CliCatalogRecord): CliCatalogGrant {
  return CliCatalogGrantSchema.parse({
    grant_id: record.id,
    project_ids: record.projectIds,
    state: record.state,
    created_at: record.createdAt.toISOString(),
    expires_at: record.expiresAt.toISOString()
  });
}
export function cliProject(record: CliBook): CliProject {
  return CliProjectSchema.parse({
    project_id: record.id,
    title: record.title,
    updated_at: record.updatedAt.toISOString()
  });
}
export function contributionReceipt(record: CliReceiptRecord): CliContributionReceipt {
  return CliContributionReceiptSchema.parse({
    operation_id: record.operationId,
    contribution_id: record.id,
    project_id: record.projectId,
    chapter_id: record.chapterId,
    basis_id: record.basisId,
    kind: record.kind,
    source: "external_cli",
    created_at: record.createdAt.toISOString()
  });
}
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
