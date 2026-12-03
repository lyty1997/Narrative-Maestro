/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：按租户、项目和稳定顺序读取 PostgreSQL 活动大纲节点。
 */

import { and, asc, desc, eq, isNull, sql } from "drizzle-orm";

import type { OutlineId, ProjectId } from "../../context.ts";
import { outlines } from "../../db/schema.ts";
import type { DbTransaction } from "../../db/transaction.ts";
import type { OutlineRecord } from "../../domain/records.ts";
import type { OutlineInsert, OutlineRepository } from "../outline-repository.ts";
import { isUniqueViolation, RepositoryConflictError } from "./errors.ts";
import { requireRow, toOutlineRecord } from "./mappers.ts";

export class PgOutlineRepository implements OutlineRepository {
  constructor(private readonly tx: DbTransaction) {}

  async listActiveByProject(projectId: ProjectId): Promise<readonly OutlineRecord[]> {
    const rows = await this.tx
      .select()
      .from(outlines)
      .where(
        and(
          eq(outlines.tenantId, sql`current_setting('app.tenant_id', true)::uuid`),
          eq(outlines.projectId, projectId),
          isNull(outlines.deletedAt)
        )
      )
      .orderBy(sql`${outlines.parentId} asc nulls first`, asc(outlines.orderIndex), asc(outlines.id));
    return rows.map(toOutlineRecord);
  }

  async lockActiveById(outlineId: OutlineId): Promise<OutlineRecord | null> {
    const rows = await this.tx
      .select()
      .from(outlines)
      .where(
        and(
          eq(outlines.tenantId, sql`current_setting('app.tenant_id', true)::uuid`),
          eq(outlines.id, outlineId),
          isNull(outlines.deletedAt)
        )
      )
      .limit(1)
      .for("update");
    return rows[0] === undefined ? null : toOutlineRecord(rows[0]);
  }

  async findLastSibling(projectId: ProjectId, parentId: OutlineId | null): Promise<OutlineRecord | null> {
    const rows = await this.tx
      .select()
      .from(outlines)
      .where(
        and(
          eq(outlines.tenantId, sql`current_setting('app.tenant_id', true)::uuid`),
          eq(outlines.projectId, projectId),
          parentId === null ? isNull(outlines.parentId) : eq(outlines.parentId, parentId),
          isNull(outlines.deletedAt)
        )
      )
      .orderBy(desc(outlines.orderIndex), desc(outlines.id))
      .limit(1);
    return rows[0] === undefined ? null : toOutlineRecord(rows[0]);
  }

  async insertOutline(input: Readonly<OutlineInsert>): Promise<OutlineRecord> {
    try {
      const rows = await this.tx
        .insert(outlines)
        .values({ ...input, metadata: { ...input.metadata } })
        .returning();
      return toOutlineRecord(requireRow(rows, "insertOutline"));
    } catch (err) {
      if (isUniqueViolation(err, "outlines_active_sibling_order_idx")) {
        throw new RepositoryConflictError("outline.order_conflict", "大纲同级排序冲突");
      }
      throw err;
    }
  }
}
