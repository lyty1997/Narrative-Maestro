/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：实现规则的 PostgreSQL 查询、写入与映射行为。
 */

/** RuleRepository 的 PG 实现：active 可见性、稳定 keyset、唯一冲突和 revision CAS 均在本层收口。 */
import { and, asc, eq, getTableColumns, isNull, or, sql } from "drizzle-orm";
import type { SQL } from "drizzle-orm";
import { z } from "zod";

import type { ProjectId, RuleId } from "../../context.ts";
import { rules, volumes } from "../../db/schema.ts";
import type { DbTransaction } from "../../db/transaction.ts";
import type { RuleRecord } from "../../domain/records.ts";
import type {
  RuleInsert,
  RuleListQuery,
  RuleRecordPage,
  RuleRepository,
  RuleRevisionPatch
} from "../rule-repository.ts";
import { decodeAndParseCursor, encodeCursor, toPage } from "./cursor.ts";
import { isUniqueViolation, RepositoryConflictError } from "./errors.ts";
import { requireRow } from "./mappers.ts";

const PgPositiveIntegerSchema = z.number().int().positive().max(2_147_483_647);
const RuleCursorSchema = z
  .object({
    v: z.literal(1),
    sort: z.literal("chapter_number_asc"),
    chapter_number: PgPositiveIntegerSchema,
    id: z.guid()
  })
  .strict();

export class PgRuleRepository implements RuleRepository {
  constructor(private readonly tx: DbTransaction) {}

  // 安排与目标章可以分属不同卷。共享锁读取必须同时锁住安排所在卷，避免等锁后采用已撤下的安排。
  private visibleRules() {
    return this.tx
      .select(getTableColumns(rules))
      .from(rules)
      .innerJoin(
        volumes,
        and(eq(volumes.id, rules.volumeId), isNull(volumes.deletedAt), isNull(rules.deletedAt))
      );
  }

  async listRules(projectId: ProjectId, input: RuleListQuery): Promise<RuleRecordPage> {
    const conds: SQL[] = [eq(rules.projectId, projectId)];
    if (input.chapterNumber !== undefined) {
      conds.push(eq(rules.chapterNumber, input.chapterNumber));
    }
    if (input.volumeId !== undefined) {
      conds.push(eq(rules.volumeId, input.volumeId));
    }
    if (input.cursor !== undefined) {
      const cursor = decodeAndParseCursor(input.cursor, RuleCursorSchema);
      conds.push(sql`(${rules.chapterNumber}, ${rules.id}) > (${cursor.chapter_number}, ${cursor.id}::uuid)`);
    }
    const rows = await this.visibleRules()
      .where(and(...conds))
      .orderBy(asc(rules.chapterNumber), asc(rules.id))
      .limit(input.limit + 1);
    return toPage(rows, input.limit, (row): string =>
      encodeCursor({
        v: 1,
        sort: "chapter_number_asc",
        chapter_number: row.chapterNumber,
        id: row.id
      })
    );
  }

  async findRuleById(ruleId: RuleId): Promise<RuleRecord | null> {
    const rows = await this.visibleRules().where(eq(rules.id, ruleId)).limit(1);
    return rows[0] ?? null;
  }

  async lockRuleForReviewBasis(ruleId: RuleId): Promise<RuleRecord | null> {
    const rows = await this.visibleRules().where(eq(rules.id, ruleId)).limit(1).for("share");
    return rows[0] ?? null;
  }

  async insertRule(input: RuleInsert): Promise<RuleRecord> {
    try {
      const rows = await this.tx
        .insert(rules)
        .values({
          id: input.id,
          tenantId: input.tenantId,
          projectId: input.projectId,
          volumeId: input.volumeId,
          chapterNumber: input.chapterNumber,
          detailedOutline: input.detailedOutline,
          writingConstraints: { ...input.writingConstraints },
          hookDesign: { ...input.hookDesign }
        })
        .returning();
      return requireRow(rows, "insertRule");
    } catch (err) {
      if (isUniqueViolation(err, "rules_tenant_project_chapter_active_idx")) {
        throw new RepositoryConflictError("rule.chapter_conflict", "同项目下该章节已存在规则");
      }
      throw err;
    }
  }

  async updateRule(input: RuleRevisionPatch): Promise<RuleRecord | null> {
    const set: Partial<typeof rules.$inferInsert> = { updatedAt: new Date() };
    const changed: SQL[] = [];

    if (input.detailedOutline !== undefined) {
      set.detailedOutline = input.detailedOutline;
      changed.push(sql`${rules.detailedOutline} IS DISTINCT FROM ${input.detailedOutline}`);
    }
    if (input.writingConstraints !== undefined) {
      set.writingConstraints = { ...input.writingConstraints };
      changed.push(
        sql`${rules.writingConstraints} IS DISTINCT FROM ${JSON.stringify(input.writingConstraints)}::jsonb`
      );
    }
    if (input.hookDesign !== undefined) {
      set.hookDesign = { ...input.hookDesign };
      changed.push(sql`${rules.hookDesign} IS DISTINCT FROM ${JSON.stringify(input.hookDesign)}::jsonb`);
    }
    if (changed.length === 0) return null;

    const rows = await this.tx
      .update(rules)
      .set({ ...set, revision: sql`${rules.revision} + 1` })
      .where(
        and(
          eq(rules.id, input.ruleId),
          eq(rules.revision, input.expectedRevision),
          isNull(rules.deletedAt),
          or(...changed)
        )
      )
      .returning();
    return rows[0] ?? null;
  }
}
