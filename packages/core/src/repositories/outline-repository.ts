/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：定义项目活动大纲节点的租户事务内读取边界。
 */

import type { OutlineId, ProjectId, TenantId } from "../context.ts";
import type { OutlineRecord } from "../domain/records.ts";

export interface OutlineInsert {
  readonly id: OutlineId;
  readonly tenantId: TenantId;
  readonly projectId: ProjectId;
  readonly parentId: OutlineId | null;
  readonly orderIndex: number;
  readonly nodeType: string;
  readonly title: string;
  readonly body: string;
  readonly metadata: Readonly<Record<string, unknown>>;
}

export interface OutlineRevisionPatch {
  readonly outlineId: OutlineId;
  readonly expectedRevision: number;
  readonly title?: string;
  readonly body?: string;
  readonly metadata?: Readonly<Record<string, unknown>>;
  readonly orderIndex?: number;
}

export interface OutlineRepository {
  listActiveByProject(projectId: ProjectId): Promise<readonly OutlineRecord[]>;
  findActiveById(outlineId: OutlineId): Promise<OutlineRecord | null>;
  lockActiveById(outlineId: OutlineId): Promise<OutlineRecord | null>;
  findLastSibling(projectId: ProjectId, parentId: OutlineId | null): Promise<OutlineRecord | null>;
  hasActiveChildren(projectId: ProjectId, outlineId: OutlineId): Promise<boolean>;
  insertOutline(input: Readonly<OutlineInsert>): Promise<OutlineRecord>;
  updateOutline(input: Readonly<OutlineRevisionPatch>): Promise<OutlineRecord | null>;
  softDeleteOutline(
    input: Readonly<{ outlineId: OutlineId; expectedRevision: number }>
  ): Promise<OutlineRecord | null>;
}
