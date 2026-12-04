/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：实现项目的 PostgreSQL 查询、写入与映射行为。
 */

/**
 * ProjectRepository 的 PG 实现（§6.2）。运行在 withTenantTransaction 的事务里，RLS 已设 app.tenant_id：
 * 故 SELECT 自动只见本租户行、跨租户读得 null；INSERT 的 tenant_id 由 RLS WITH CHECK 兜底。
 */
import { and, desc, eq, isNull, sql } from "drizzle-orm";
import { z } from "zod";

import type { ProjectId } from "../../context.ts";
import { projects } from "../../db/schema.ts";
import type { DbTransaction } from "../../db/transaction.ts";
import type { ProjectRecord } from "../../domain/records.ts";
import type {
  ProjectInsert,
  ProjectListQuery,
  ProjectMetadataPatch,
  ProjectRecordPage,
  ProjectRepository
} from "../project-repository.ts";
import { decodeAndParseCursor, encodeCursor, PostgresTimestamptzCursorSchema, toPage } from "./cursor.ts";
import { isUniqueViolation, RepositoryConflictError } from "./errors.ts";
import { requireRow } from "./mappers.ts";

// M1 固定 cursor ABI；旧 shorthand {u,i} 一次性失效并按 invalid_cursor 返回，不静默降级到第一页。
const ProjectCursorSchema = z
  .object({
    v: z.literal(1),
    sort: z.literal("updated_at_desc"),
    updated_at: PostgresTimestamptzCursorSchema,
    id: z.guid()
  })
  .strict();

export class PgProjectRepository implements ProjectRepository {
  constructor(private readonly tx: DbTransaction) {}

  async listProjects(input: ProjectListQuery): Promise<ProjectRecordPage> {
    const conds = [isNull(projects.deletedAt)];
    if (input.status !== undefined) conds.push(eq(projects.status, input.status));
    if (input.cursor !== undefined) {
      const cursor = decodeAndParseCursor(input.cursor, ProjectCursorSchema);
      // 行值比较实现 keyset：(updated_at, id) < (上一页末行)。updated_at 按**毫秒粒度**比较
      //（date_trunc 到 ms）——游标里的 u 来自 JS Date.toISOString()（毫秒精度），PG 存微秒；同毫秒 updated_at
      // 的两行若不截断，其 µs > 游标 ms 会被整组判「不小于游标」漏翻（跳页）。与 chapter-version-repository 同款修复
      //（#27：project 独立事务、updated_at 撞同毫秒概率极低故未暴露，仍按对称收口）。
      conds.push(
        sql`(date_trunc('milliseconds', ${projects.updatedAt}), ${projects.id}) < (${cursor.updated_at}::timestamptz, ${cursor.id}::uuid)`
      );
    }
    const rows = await this.tx
      .select()
      .from(projects)
      .where(and(...conds))
      // ORDER BY 与 keyset 同用毫秒粒度表达式：同毫秒行的次序完全由 id 次级键决定（与游标一致，防跳页/重复）。
      .orderBy(sql`date_trunc('milliseconds', ${projects.updatedAt}) desc`, desc(projects.id))
      .limit(input.limit + 1);
    return toPage(rows, input.limit, (row): string =>
      encodeCursor({
        v: 1,
        sort: "updated_at_desc",
        updated_at: row.updatedAt.toISOString(),
        id: row.id
      })
    );
  }

  async findProjectById(projectId: ProjectId): Promise<ProjectRecord | null> {
    const rows = await this.tx
      .select()
      .from(projects)
      .where(
        and(
          eq(projects.tenantId, sql`current_setting('app.tenant_id', true)::uuid`),
          eq(projects.id, projectId)
        )
      )
      .limit(1);
    return rows[0] ?? null;
  }

  async lockActiveProjectById(projectId: ProjectId, mode: "update" | "share"): Promise<ProjectRecord | null> {
    const rows = await this.tx
      .select()
      .from(projects)
      .where(
        and(
          eq(projects.tenantId, sql`current_setting('app.tenant_id', true)::uuid`),
          eq(projects.id, projectId),
          isNull(projects.deletedAt)
        )
      )
      .limit(1)
      .for(mode);
    return rows[0] ?? null;
  }

  async insertProject(input: ProjectInsert): Promise<ProjectRecord> {
    try {
      const rows = await this.tx
        .insert(projects)
        .values({
          id: input.id,
          tenantId: input.tenantId,
          title: input.title,
          templateId: input.templateId,
          guidanceLevel: input.guidanceLevel,
          autoAdvance: input.autoAdvance,
          monthlyCostLimitMicrounits: input.monthlyCostLimitMicrounits,
          gitRepoPath: input.gitRepoPath
        })
        .returning();
      return requireRow(rows, "insertProject");
    } catch (err) {
      // 同租户未删除项目 title 唯一（projects_tenant_title_active_idx）；命中 → 稳定冲突码，
      // service 转 DomainError("project.title_conflict")。限定约束名，避免 git_repo_path 唯一索引误判。
      if (isUniqueViolation(err, "projects_tenant_title_active_idx")) {
        throw new RepositoryConflictError("project.title_conflict", "项目标题在同租户下已存在");
      }
      throw err;
    }
  }

  async updateProjectMetadata(
    projectId: ProjectId,
    patch: ProjectMetadataPatch
  ): Promise<ProjectRecord | null> {
    const set: Partial<typeof projects.$inferInsert> = { updatedAt: new Date() };
    if (patch.title !== undefined) set.title = patch.title;
    if (patch.guidanceLevel !== undefined) set.guidanceLevel = patch.guidanceLevel;
    if (patch.autoAdvance !== undefined) set.autoAdvance = patch.autoAdvance;
    if (patch.monthlyCostLimitMicrounits !== undefined) {
      set.monthlyCostLimitMicrounits = patch.monthlyCostLimitMicrounits;
    }
    // Readonly<Record> → 复制成可变对象再写（不原地改入参）。
    if (patch.modelPreferences !== undefined) set.modelPreferences = { ...patch.modelPreferences };
    if (patch.styleConfig !== undefined) set.styleConfig = { ...patch.styleConfig };

    try {
      const rows = await this.tx
        .update(projects)
        .set(set)
        .where(and(eq(projects.id, projectId), isNull(projects.deletedAt)))
        .returning();
      return rows[0] ?? null;
    } catch (err) {
      // INSERT / UPDATE 两条标题写路径必须对同一约束给出同一稳定业务冲突；其它 PG 异常原样上抛。
      if (isUniqueViolation(err, "projects_tenant_title_active_idx")) {
        throw new RepositoryConflictError("project.title_conflict", "项目标题在同租户下已存在");
      }
      throw err;
    }
  }

  async softDeleteProject(projectId: ProjectId): Promise<ProjectRecord | null> {
    const now = new Date();
    const rows = await this.tx
      .update(projects)
      .set({ deletedAt: now, updatedAt: now })
      .where(and(eq(projects.id, projectId), isNull(projects.deletedAt)))
      .returning();
    return rows[0] ?? null;
  }
}
