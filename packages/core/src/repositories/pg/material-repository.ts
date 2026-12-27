/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：锁定作者的作品，按原章和计划的双向唯一关系写入及分页回读准确证据。
 */

import { and, desc, eq, isNull, or, sql } from "drizzle-orm";
import { z } from "zod";
import type { ChapterId, Page, PageQuery, ProjectId, RuleId } from "../../context.ts";
import { PgMaterialHistory } from "./material-history.ts";
import { draftAdoptions, materialVersions as versions, projects, tenants } from "../../db/schema.ts";
import type {
  AdoptionInput,
  LastDraftAdoption,
  LinkPlanInput,
  MaterialRepository,
  PlanDetail,
  PlanTarget,
  PlanVersion
} from "../material-repository.ts";
import { decodeAndParseCursor, encodeCursor, PostgresTimestamptzCursorSchema, toPage } from "./cursor.ts";
import { isUniqueViolation } from "./errors.ts";

const tenantId = sql`current_setting('app.tenant_id',true)::uuid`;
const userId = sql`current_setting('app.user_id',true)::uuid`;
const owner = and(eq(versions.tenantId, tenantId), eq(versions.userId, userId));
const history = {
  id: versions.id,
  projectId: versions.projectId,
  ruleId: versions.ruleId,
  chapterId: versions.chapterId,
  revision: versions.revision,
  chapterRevision: versions.chapterRevision,
  catalogRevision: versions.catalogRevision,
  operation: versions.operation,
  createdAt: versions.createdAt
};
function plan(target: PlanTarget) {
  return and(owner, eq(versions.projectId, target.projectId), eq(versions.ruleId, target.ruleId));
}
export class PgMaterialRepository extends PgMaterialHistory implements MaterialRepository {
  async lockAdoptionOwner(): Promise<boolean> {
    const [row] = await this.tx.execute(sql`select public.lock_draft_adoption_owner() as allowed`);
    return row?.["allowed"] === true;
  }
  async latestAdoption(projectId: ProjectId, chapterId: ChapterId): Promise<LastDraftAdoption | null> {
    const a = draftAdoptions;
    const [row] = await this.tx
      .select({
        id: a.id,
        writingId: a.writingId,
        cliContributionId: a.cliContributionId,
        beforeVersionId: a.beforeVersionId,
        chapterRevision: a.chapterRevision,
        resultRevision: a.resultRevision
      })
      .from(a)
      .where(
        and(
          eq(a.tenantId, tenantId),
          eq(a.userId, userId),
          eq(a.projectId, projectId),
          eq(a.chapterId, chapterId)
        )
      )
      .orderBy(desc(a.resultRevision))
      .limit(1);
    if (!row) return null;
    const { writingId, cliContributionId, ...rest } = row;
    if (writingId !== null && cliContributionId === null) return { ...rest, writingId };
    if (cliContributionId !== null && writingId === null) return { ...rest, cliContributionId };
    throw new Error("采纳记录未指向唯一建议");
  }
  async recordAdoption(input: AdoptionInput): Promise<void> {
    await this.tx.insert(draftAdoptions).values(input);
  }
  async lockCatalog(projectId: ProjectId, mode: "update" | "share"): Promise<number | null> {
    const [row] = await this.tx
      .select({ revision: projects.catalogRevision })
      .from(projects)
      .innerJoin(tenants, and(eq(tenants.id, projects.tenantId), eq(tenants.ownerUserId, userId)))
      .where(and(eq(projects.tenantId, tenantId), eq(projects.id, projectId), isNull(projects.deletedAt)))
      .for(mode, { of: projects });
    return row?.revision ?? null;
  }
  async insertLink(input: LinkPlanInput): Promise<PlanVersion | null> {
    try {
      const [saved] = await this.tx.insert(versions).values(input).returning(history);
      if (!saved) throw new Error("未写入关联原件");
      return saved;
    } catch (error) {
      if (
        isUniqueViolation(error, "material_link_rule_idx") ||
        isUniqueViolation(error, "material_link_chapter_idx")
      )
        return null;
      throw error;
    }
  }
  async links(projectId: ProjectId, ruleId: RuleId, chapterId?: ChapterId): Promise<readonly PlanVersion[]> {
    return this.tx
      .select(history)
      .from(versions)
      .where(
        and(
          owner,
          eq(versions.projectId, projectId),
          eq(versions.operation, "link"),
          or(
            eq(versions.ruleId, ruleId),
            chapterId === undefined ? undefined : eq(versions.chapterId, chapterId)
          )
        )
      );
  }
  async getPlan(target: PlanTarget, versionId: string): Promise<PlanDetail | null> {
    const [item] = await this.tx
      .select({ ...history, original: versions.original })
      .from(versions)
      .where(and(plan(target), eq(versions.id, versionId)))
      .limit(1);
    return item ?? null;
  }
  async listPlans(target: PlanTarget, page: PageQuery): Promise<Page<PlanVersion>> {
    const cursor =
      page.cursor === undefined
        ? null
        : decodeAndParseCursor(
            page.cursor,
            z
              .object({
                v: z.literal(1),
                sort: z.literal("created_at_desc"),
                material_id: z.literal(target.ruleId),
                created_at: PostgresTimestamptzCursorSchema,
                id: z.guid()
              })
              .strict()
          );
    const items = await this.tx
      .select(history)
      .from(versions)
      .where(
        and(
          plan(target),
          cursor
            ? sql`(${versions.createdAt},${versions.id}) < (${cursor.created_at}::timestamptz,${cursor.id}::uuid)`
            : undefined
        )
      )
      .orderBy(desc(versions.createdAt), desc(versions.id))
      .limit(page.limit + 1);
    return toPage(items, page.limit, (item) =>
      encodeCursor({
        v: 1,
        sort: "created_at_desc",
        material_id: target.ruleId,
        created_at: item.createdAt.toISOString(),
        id: item.id
      })
    );
  }
}
