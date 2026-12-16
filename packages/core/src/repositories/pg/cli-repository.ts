/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：按摘要引导 CLI 身份，租户事务内锁定授权、检查原登录并保存一次性配对。
 */

import { and, desc, eq, isNull, sql } from "drizzle-orm";
import { z } from "zod";
import {
  CliAllowSchema,
  CliKindSchema,
  createUuidV7,
  type CliKind,
  CliGrantStateSchema,
  CliMaterialsSchema,
  UuidSchema
} from "@narrative-maestro/shared";
import type { Page, PageQuery, TenantContext } from "../../context.ts";
import type { DbTransaction } from "../../db/transaction.ts";
import { cliGrants as grants, cliContributions as contributions, projects } from "../../db/schema.ts";
import { DomainError } from "../../errors.ts";
import type {
  CliGrantInsert,
  CliGrantRecord,
  CliIdentityReader,
  CliRepository,
  CliContributionQuery,
  CliStoredContribution,
  CliReceiptRecord
} from "../cli-repository.ts";
import { decodeAndParseCursor, encodeCursor, toPage, PostgresTimestamptzCursorSchema } from "./cursor.ts";
import { isInsufficientPrivilege } from "./errors.ts";

const Target = z.strictObject({
  revision: z.int().positive(),
  gitRef: z.string().nullable(),
  draftRevision: z.int().positive(),
  hasDraft: z.boolean()
});
const tenantId = sql<string>`current_setting('app.tenant_id', true)::uuid`;
const userId = sql<string>`current_setting('app.user_id', true)::uuid`;
const owner = and(eq(grants.tenantId, tenantId), eq(grants.userId, userId));
const historyFields = {
  id: contributions.id,
  operationId: contributions.operationId,
  projectId: contributions.projectId,
  chapterId: grants.chapterId,
  basisId: contributions.basisId,
  kind: contributions.kind,
  createdAt: contributions.createdAt
};
const historyOwner = and(owner, eq(contributions.tenantId, tenantId), eq(contributions.userId, userId));
const historyLink = and(
  eq(contributions.grantId, grants.id),
  eq(contributions.projectId, grants.projectId),
  eq(contributions.basisId, grants.basisId)
);
const CreatedCursor = z.strictObject({
  v: z.literal(1),
  sort: z.literal("created_at_desc"),
  created_at: PostgresTimestamptzCursorSchema,
  id: UuidSchema,
  project: UuidSchema
});
const GrantCursor = CreatedCursor.extend({ list: z.literal("grants") });
const HistoryCursor = CreatedCursor.extend({
  list: z.literal("contributions"),
  chapter: UuidSchema.optional(),
  operation: UuidSchema.optional()
});
// JS Date 会丢掉最后三位微秒，不能用它生成数据库分页键。
function pageTime(table: typeof grants | typeof contributions) {
  return sql<string>`to_char(${table.createdAt} AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;
}
function before(table: typeof grants | typeof contributions, cursor: z.infer<typeof CreatedCursor> | null) {
  return cursor
    ? sql`(${table.createdAt},${table.id}) < (${cursor.created_at}::timestamptz,${cursor.id}::uuid)`
    : undefined;
}

export class PgCliIdentityReader implements CliIdentityReader {
  constructor(private readonly tx: DbTransaction) {}
  async resolve(pairCode: string): Promise<TenantContext | null> {
    const rows = await this.tx.execute(sql`SELECT tenant_id, user_id FROM public.cli_principal(${pairCode})`);
    const row = rows[0];
    return row
      ? { tenantId: UuidSchema.parse(row["tenant_id"]), userId: UuidSchema.parse(row["user_id"]) }
      : null;
  }
}

function mapGrant(row: { record: typeof grants.$inferSelect; title: string; state: string }): CliGrantRecord {
  const g = row.record;
  return {
    id: g.id,
    projectId: g.projectId,
    chapterId: g.chapterId,
    pairCode: g.pairCode,
    sessionDigest: g.sessionDigest,
    basisId: g.basisId,
    title: row.title,
    question: g.question,
    materials: CliMaterialsSchema.parse(g.materials),
    allow: CliAllowSchema.parse(g.allowed),
    target: Target.nullable().parse(g.target),
    createdAt: g.createdAt,
    expiresAt: g.expiresAt,
    state: CliGrantStateSchema.parse(row.state)
  };
}
export class PgCliRepository implements CliRepository {
  constructor(private readonly tx: DbTransaction) {}
  private query() {
    return this.tx
      .select({
        record: grants,
        time: pageTime(grants),
        title: projects.title,
        state: sql<string>`CASE WHEN ${grants.revokedAt} IS NOT NULL THEN 'revoked'
        WHEN public.cli_session_deadline(${grants.sessionDigest}) IS NULL THEN 'session_ended'
        WHEN ${grants.expiresAt} <= clock_timestamp() THEN 'expired'
        ELSE 'active' END`
      })
      .from(grants)
      .innerJoin(
        projects,
        and(
          eq(projects.id, grants.projectId),
          eq(projects.tenantId, grants.tenantId),
          isNull(projects.deletedAt)
        )
      );
  }
  async insert(input: CliGrantInsert): Promise<void> {
    const [session] = await this.tx.execute(
      sql`SELECT public.cli_session_deadline(${input.sessionDigest}) > clock_timestamp() AS live`
    );
    if (session?.["live"] !== true) throw new DomainError("auth.session_expired");
    const [created] = await this.tx
      .insert(grants)
      .values({
        id: input.id,
        tenantId,
        userId,
        projectId: input.projectId,
        chapterId: input.chapterId,
        pairCode: input.pairCode,
        sessionDigest: input.sessionDigest,
        basisId: input.basisId,
        question: input.question,
        materials: input.materials,
        target: input.target,
        allowed: [...input.allow],
        createdAt: sql`transaction_timestamp()`,
        expiresAt: sql`least(public.cli_session_deadline(${input.sessionDigest}), transaction_timestamp()+interval '60 minutes')`
      })
      .onConflictDoNothing({ target: grants.pairCode })
      .returning({ id: grants.id });
    if (!created) throw new DomainError("cli.pair_used");
  }
  async lockByCode(
    pairCode: string,
    mode: "share" | "update"
  ): Promise<Pick<CliGrantRecord, "id" | "projectId"> | null> {
    const [row] = await this.tx
      .select({ id: grants.id, projectId: grants.projectId })
      .from(grants)
      .where(and(owner, eq(grants.pairCode, pairCode), isNull(grants.revokedAt)))
      .for(mode);
    return row ?? null;
  }
  async findById(projectId: string, id: string): Promise<CliGrantRecord | null> {
    const [row] = await this.query().where(and(owner, eq(grants.projectId, projectId), eq(grants.id, id)));
    return row ? mapGrant(row) : null;
  }
  async list(projectId: string, input: PageQuery): Promise<Page<CliGrantRecord>> {
    const cursor = input.cursor === undefined ? null : decodeAndParseCursor(input.cursor, GrantCursor);
    if (cursor && cursor.project !== projectId) throw new DomainError("request.invalid_cursor");
    const rows = await this.query()
      .where(and(owner, eq(grants.projectId, projectId), before(grants, cursor)))
      .orderBy(desc(grants.createdAt), desc(grants.id))
      .limit(input.limit + 1);
    const page = toPage(rows, input.limit, (row) =>
      encodeCursor({
        v: 1,
        list: "grants",
        project: projectId,
        sort: "created_at_desc",
        created_at: row.time,
        id: row.record.id
      })
    );
    return { ...page, items: page.items.map(mapGrant) };
  }
  async revoke(projectId: string, id: string): Promise<void> {
    await this.tx
      .update(grants)
      .set({ revokedAt: sql`clock_timestamp()` })
      .where(and(owner, eq(grants.projectId, projectId), eq(grants.id, id), isNull(grants.revokedAt)));
  }
  async receipt(grant: CliGrantRecord, operationId: string): Promise<CliReceiptRecord | null> {
    // 只读同一授权已落库的回执字段。原章来自不可修改的授权，查询不取正文。
    const [row] = await this.tx
      .select({
        id: contributions.id,
        operationId: contributions.operationId,
        kind: contributions.kind,
        projectId: contributions.projectId,
        basisId: contributions.basisId,
        createdAt: contributions.createdAt
      })
      .from(contributions)
      .where(
        and(
          eq(contributions.tenantId, tenantId),
          eq(contributions.userId, userId),
          eq(contributions.grantId, grant.id),
          eq(contributions.operationId, operationId),
          eq(contributions.projectId, grant.projectId),
          eq(contributions.basisId, grant.basisId)
        )
      );
    return row ? { ...row, kind: CliKindSchema.parse(row.kind), chapterId: grant.chapterId } : null;
  }
  async contributions(projectId: string, input: CliContributionQuery): Promise<Page<CliReceiptRecord>> {
    const filter = {
      project: projectId,
      ...(input.chapterId ? { chapter: input.chapterId } : {}),
      ...(input.operationId ? { operation: input.operationId } : {})
    };
    const cursor = input.cursor === undefined ? null : decodeAndParseCursor(input.cursor, HistoryCursor);
    if (
      cursor &&
      (cursor.project !== filter.project ||
        cursor.chapter !== filter.chapter ||
        cursor.operation !== filter.operation)
    )
      throw new DomainError("request.invalid_cursor");
    // 列表不读取交稿正文。
    const rows = await this.tx
      .select({
        record: historyFields,
        time: pageTime(contributions)
      })
      .from(contributions)
      .innerJoin(grants, historyLink)
      .where(
        and(
          historyOwner,
          eq(contributions.projectId, projectId),
          input.chapterId ? eq(grants.chapterId, input.chapterId) : undefined,
          input.operationId ? eq(contributions.operationId, input.operationId) : undefined,
          before(contributions, cursor)
        )
      )
      .orderBy(desc(contributions.createdAt), desc(contributions.id))
      .limit(input.limit + 1);
    const page = toPage(rows, input.limit, (r) =>
      encodeCursor({
        v: 1,
        list: "contributions",
        sort: "created_at_desc",
        created_at: r.time,
        id: r.record.id,
        ...filter
      })
    );
    return {
      ...page,
      items: page.items.map(({ record }) => ({ ...record, kind: CliKindSchema.parse(record.kind) }))
    };
  }
  async contribution(projectId: string, id: string): Promise<CliStoredContribution | null> {
    const [row] = await this.tx
      .select({ ...historyFields, grantId: contributions.grantId, text: contributions.body })
      .from(contributions)
      .innerJoin(grants, historyLink)
      .where(and(historyOwner, eq(contributions.projectId, projectId), eq(contributions.id, id)));
    return row ? { ...row, kind: CliKindSchema.parse(row.kind) } : null;
  }
  async contribute(
    grant: CliGrantRecord,
    operationId: string,
    kind: CliKind,
    text: string
  ): Promise<CliReceiptRecord> {
    // RLS 在真正写入时才判定时限。回滚本次 INSERT 后用原事务复查，不能将其他权限错误吞作过期。
    const [row] = await this.tx
      .transaction(async (tx) =>
        tx
          .insert(contributions)
          .values({
            id: createUuidV7(),
            tenantId,
            userId,
            projectId: grant.projectId,
            grantId: grant.id,
            basisId: grant.basisId,
            operationId,
            kind,
            body: text,
            source: "external_cli"
          })
          .onConflictDoNothing({ target: [contributions.grantId, contributions.operationId] })
          .returning({ id: contributions.id, createdAt: contributions.createdAt })
      )
      .catch(async (error: unknown) => {
        if (
          isInsufficientPrivilege(error) &&
          (await this.findById(grant.projectId, grant.id))?.state !== "active"
        )
          throw new DomainError("cli.grant_invalid");
        throw error;
      });
    if (!row) throw new DomainError("request.idempotency_conflict");
    return {
      ...row,
      operationId,
      kind,
      projectId: grant.projectId,
      chapterId: grant.chapterId,
      basisId: grant.basisId
    };
  }
}
