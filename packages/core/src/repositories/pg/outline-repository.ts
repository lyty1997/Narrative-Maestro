/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：按租户、项目和稳定顺序读取 PostgreSQL 活动大纲节点。
 */

import { and, asc, eq, isNull, sql } from "drizzle-orm";

import type { ProjectId } from "../../context.ts";
import { outlines } from "../../db/schema.ts";
import type { DbTransaction } from "../../db/transaction.ts";
import type { OutlineRecord } from "../../domain/records.ts";
import type { OutlineRepository } from "../outline-repository.ts";
import { toOutlineRecord } from "./mappers.ts";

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
}
