/**
 * ProjectRepository 的 PG 实现（§6.2）。运行在 withTenantTransaction 的事务里，RLS 已设 app.tenant_id：
 * 故 SELECT 自动只见本租户行、跨租户读得 null；INSERT 的 tenant_id 由 RLS WITH CHECK 兜底。
 */
import { and, desc, eq, isNull, sql } from "drizzle-orm";
import { z } from "zod";

import type { PageQuery, ProjectId } from "../../context.ts";
import { projects } from "../../db/schema.ts";
import type { DbTransaction } from "../../db/transaction.ts";
import type { ProjectRecord } from "../../domain/records.ts";
import type {
  ProjectInsert,
  ProjectMetadataPatch,
  ProjectRecordPage,
  ProjectRepository
} from "../project-repository.ts";
import { decodeCursor, encodeCursor, toPage } from "./cursor.ts";
import { isUniqueViolation, RepositoryConflictError } from "./errors.ts";
import { requireRow } from "./mappers.ts";

// 游标形状：(updated_at ISO, id)。对应 ORDER BY updated_at DESC, id DESC 的 keyset。
const ProjectCursorSchema = z.object({ u: z.string(), i: z.string() });

export class PgProjectRepository implements ProjectRepository {
  constructor(private readonly tx: DbTransaction) {}

  async listProjects(input: PageQuery): Promise<ProjectRecordPage> {
    const conds = [isNull(projects.deletedAt)];
    if (input.cursor !== undefined) {
      const { u, i } = ProjectCursorSchema.parse(decodeCursor(input.cursor));
      // 行值比较实现 keyset：(updated_at, id) < (上一页末行)。
      conds.push(sql`(${projects.updatedAt}, ${projects.id}) < (${u}::timestamptz, ${i}::uuid)`);
    }
    const rows = await this.tx
      .select()
      .from(projects)
      .where(and(...conds))
      .orderBy(desc(projects.updatedAt), desc(projects.id))
      .limit(input.limit + 1);
    return toPage(rows, input.limit, (r): string => encodeCursor({ u: r.updatedAt.toISOString(), i: r.id }));
  }

  async findProjectById(projectId: ProjectId): Promise<ProjectRecord | null> {
    const rows = await this.tx.select().from(projects).where(eq(projects.id, projectId)).limit(1);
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

    const rows = await this.tx
      .update(projects)
      .set(set)
      .where(and(eq(projects.id, projectId), isNull(projects.deletedAt)))
      .returning();
    return rows[0] ?? null;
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
