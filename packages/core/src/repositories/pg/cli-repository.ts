/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：按摘要引导 CLI 身份，租户事务内锁定授权、检查原登录并保存一次性配对。
 */

import { useShared } from "./cli-channel.ts";
import { and, desc, eq, inArray, isNull, or, sql, type SQL } from "drizzle-orm";
import { z } from "zod";
import {
  CliAllowSchema,
  CliExecutorSchema,
  CliKindSchema,
  createUuidV7,
  CliGrantStateSchema,
  CliMaterialsSchema,
  UuidSchema
} from "@narrative-maestro/shared";
import type { Page, PageQuery } from "../../context.ts";
import type { DbTransaction } from "../../db/transaction.ts";
import { cliGrants as grants, cliContributions as contributions, projects } from "../../db/schema.ts";
import { DomainError } from "../../errors.ts";
import type {
  CliGrantInsert,
  CliGrantPage,
  CliGrantRecord,
  CliRepository,
  CliContributionInput,
  CliContributionQuery,
  CliStoredContribution,
  CliReceiptRecord
} from "../cli-repository.ts";
import { decodeAndParseCursor, encodeCursor, toPage, PostgresTimestamptzCursorSchema } from "./cursor.ts";
import { PgCliHistoryRepository } from "./cli-history.ts";
import { PgCliDirectorRepository } from "./cli-director.ts";
import { isInsufficientPrivilege, isUniqueViolation } from "./errors.ts";

import {
  tenantId,
  userId,
  prepareHandoff,
  grantBinding,
  sessionFields,
  pairConflict,
  grantState,
  cursorTime,
  before
} from "./cli-common.ts";
import type { CliEndPrincipal, CliSessionProof } from "../cli-pair.ts";
import { PgCliCatalogRepository } from "./cli-catalog.ts";
import { PgCliRenewalRepository } from "./cli-renewal.ts";

const Target = z.strictObject({
  revision: z.int().positive(),
  gitRef: z.string().nullable(),
  draftRevision: z.int().positive(),
  hasDraft: z.boolean()
});
const owner = and(eq(grants.tenantId, tenantId), eq(grants.userId, userId));
// 使用与授权回读相同的 UTC 毫秒。不能先交给 PG 解析后再截断，
// 超过六位的小数可能已经被数据库舍入到了下一毫秒。
const wireInstant = (value: string): string => new Date(value).toISOString();
const receiptFields = {
  id: contributions.id,
  operationId: contributions.operationId,
  projectId: contributions.projectId,
  basisId: contributions.basisId,
  kind: contributions.kind,
  executor: contributions.executor,
  createdAt: contributions.createdAt
};
const historyFields = { ...receiptFields, chapterId: grants.chapterId };
type ReceiptRow = Pick<typeof contributions.$inferSelect, keyof typeof receiptFields>;

// 只取交稿当时的声明。旧记录在响应和幂等快照中都必须省略该字段。
function mapReceipt(row: ReceiptRow, chapterId: string | null): CliReceiptRecord {
  return {
    id: row.id,
    operationId: row.operationId,
    projectId: row.projectId,
    chapterId,
    basisId: row.basisId,
    kind: CliKindSchema.parse(row.kind),
    ...(row.executor !== null && { executor: CliExecutorSchema.parse(row.executor) }),
    createdAt: row.createdAt
  };
}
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
function mapGrant(row: {
  record: typeof grants.$inferSelect;
  title: string;
  state: string;
  binding: CliGrantRecord["binding"];
}): CliGrantRecord {
  const g = row.record;
  return {
    ...(g.periodKind === "creation" && { periodKind: "creation" as const }),
    id: g.id,
    projectId: g.projectId,
    chapterId: g.chapterId,
    pairCode: g.pairCode,
    ...(g.pairSessionId !== null && { pairSessionId: g.pairSessionId }),
    binding: row.binding ?? null,
    sessionDigest: g.sessionDigest,
    basisId: g.basisId,
    title: row.title,
    question: g.question,
    ...(g.directorChat && { directorChat: true }),
    ...(g.historyMessageIds.length > 0 && { historyMessageIds: g.historyMessageIds }),
    materials: CliMaterialsSchema.parse(g.materials),
    allow: CliAllowSchema.parse(g.allowed),
    target: Target.nullable().parse(g.target),
    createdAt: g.createdAt,
    expiresAt: g.expiresAt,
    state: CliGrantStateSchema.parse(row.state)
  };
}
export class PgCliRepository implements CliRepository {
  readonly renewal: PgCliRenewalRepository;
  readonly catalog: PgCliCatalogRepository;
  readonly director: PgCliDirectorRepository;
  readonly history: PgCliHistoryRepository;
  constructor(private readonly tx: DbTransaction) {
    this.catalog = new PgCliCatalogRepository(tx);
    this.renewal = new PgCliRenewalRepository(tx);
    this.director = new PgCliDirectorRepository(tx);
    this.history = new PgCliHistoryRepository(tx);
  }
  private query(list?: { range: SQL | undefined }) {
    return this.tx
      .select({
        record: grants,
        time: cursorTime(grants.createdAt),
        title: projects.title,
        binding: grantBinding(grants),
        state: list
          ? sql<string>`public.cli_list_state(${grants.id})`
          : sql<string>`CASE WHEN ${grants.periodKind}='creation'
              THEN public.cli_list_state(${grants.id}) ELSE ${grantState(grants)} END`,
        inRange: list?.range ? sql<boolean>`${list.range}` : sql<boolean>`true`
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
  async endPair(source: CliSessionProof, grant: CliEndPrincipal): Promise<boolean> {
    await useShared(this.tx, source);
    const [row] = await this.tx.execute(sql`SELECT public.cli_end_pair(
      ${source.sessionId}::uuid, ${source.channel?.deviceId ?? null}::uuid, ${source.pairCode}, ${source.proofDigest},
      ${grant.projectId}::uuid, ${grant.grantId}::uuid) AS ended`);
    return row?.["ended"] === true;
  }
  async lockSource(projectId: string | null, grantId: string): Promise<boolean> {
    const kind = projectId === null ? "catalog" : "project";
    const [row] = await this.tx.execute(
      sql`SELECT public.cli_lock_source(${kind},${projectId}::uuid,${grantId}::uuid) AS active`
    );
    return z.boolean().parse(row?.["active"]);
  }
  async recordActivity(sessionDigest: string, grantId: string, projectId: string | null): Promise<boolean> {
    const scope = projectId === null ? "catalog" : "project";
    const [row] = await this.tx.execute(sql`SELECT public.record_cli_author_activity(
      ${scope}::text,${projectId}::uuid,${grantId}::uuid,${sessionDigest}::text
    ) AS updated`);
    return z.boolean().parse(row?.["updated"]);
  }
  async insert(input: CliGrantInsert): Promise<void> {
    if (input.period && (!input.shared || !input.pairSessionId)) throw new DomainError("cli.scope_denied");
    await prepareHandoff(this.tx, input);
    const fields = await sessionFields(this.tx, input.sessionDigest);
    const period = input.period;
    const clock = period
      ? await this.tx.execute(sql`SELECT date_trunc('milliseconds',clock_timestamp())::text AS issued`)
      : [];
    const issued = clock[0]?.["issued"];
    if (
      period &&
      (typeof issued !== "string" || ("until" in period && Date.parse(period.until) <= Date.parse(issued)))
    ) {
      throw new DomainError("request.validation_failed");
    }
    const [created] = await this.tx
      .insert(grants)
      .values({
        id: input.id,
        ...fields,
        ...(period && {
          periodKind: "creation",
          createdAt: sql`${issued}::timestamptz`,
          lastAuthorActivityAt: sql`${issued}::timestamptz`,
          expiresAt:
            "hours" in period
              ? sql`${issued}::timestamptz + make_interval(hours => ${period.hours}::integer)`
              : sql`${wireInstant(period.until)}::timestamptz`
        }),
        projectId: input.projectId,
        chapterId: input.chapterId,
        pairCode: input.pairCode,
        pairSessionId: input.pairSessionId ?? null,
        basisId: input.basisId,
        question: input.question,
        directorChat: input.directorChat ?? false,
        historyMessageIds: [...(input.historyMessageIds ?? [])],
        materials: input.materials,
        target: input.target,
        allowed: [...input.allow]
      })
      .onConflictDoNothing({ target: grants.pairCode })
      .returning({ id: grants.id })
      .catch(pairConflict);
    if (!created) throw new DomainError("cli.pair_used");
  }
  async extend(projectId: string, id: string, expected: string, expires: string) {
    // 历史截止可能精确到微秒。仅在其毫秒表示匹配时取回原值，保留数据库精度，
    // 由 cli_extend_period 获锁后再次严格比较。并发延期必定跨越毫秒边界。
    const original = this.tx
      .select({ at: grants.expiresAt })
      .from(grants)
      .where(
        and(
          owner,
          eq(grants.projectId, projectId),
          eq(grants.id, id),
          sql`date_trunc('milliseconds',${grants.expiresAt}) = ${wireInstant(expected)}::timestamptz`
        )
      );
    const [row] = await this.tx.execute(sql`SELECT public.cli_extend_period(
      ${projectId}::uuid,${id}::uuid,(${original}),${wireInstant(expires)}::timestamptz) AS updated`);
    return row?.["updated"] === true;
  }
  private byCode(pairCode: string) {
    return this.tx
      .select({ id: grants.id, projectId: grants.projectId })
      .from(grants)
      .where(and(owner, eq(grants.pairCode, pairCode), isNull(grants.revokedAt), isNull(grants.retiredAt)));
  }
  async findByCode(pairCode: string) {
    const [ref] = await this.byCode(pairCode);
    return ref ?? null;
  }
  async lockByCode(
    pairCode: string,
    mode: "share" | "update"
  ): Promise<Pick<CliGrantRecord, "id" | "projectId"> | null> {
    const [row] = await this.byCode(pairCode).for(mode);
    return row ?? null;
  }
  async findById(projectId: string, id: string): Promise<CliGrantRecord | null> {
    const [row] = await this.query().where(and(owner, eq(grants.projectId, projectId), eq(grants.id, id)));
    return row ? mapGrant(row) : null;
  }
  async list(projectId: string, input: PageQuery): Promise<CliGrantPage> {
    const cursor = input.cursor === undefined ? null : decodeAndParseCursor(input.cursor, GrantCursor);
    if (cursor && cursor.project !== projectId) throw new DomainError("request.invalid_cursor");
    // 在同一快照内多取至多一行，页外记录只用于确认交接，不参与本页游标。
    const range = before(grants, cursor);
    const book = and(owner, eq(grants.projectId, projectId));
    const ids = this.tx
      .select({ id: grants.id })
      .from(grants)
      .where(and(book, range))
      .orderBy(desc(grants.createdAt), desc(grants.id))
      .limit(input.limit + 1);
    const rows = await this.query({ range })
      .where(and(book, or(inArray(grants.id, ids), and(isNull(grants.revokedAt), isNull(grants.retiredAt)))))
      .orderBy(desc(grants.createdAt), desc(grants.id));
    const page = toPage(rows.filter((r) => r.inRange).slice(0, input.limit + 1), input.limit, (row) =>
      encodeCursor({
        v: 1,
        list: "grants",
        project: projectId,
        sort: "created_at_desc",
        created_at: row.time,
        id: row.record.id
      })
    );
    const activeGrantId = rows.find((row) => row.state === "active")?.record.id ?? null;
    return { ...page, items: page.items.map(mapGrant), activeGrantId };
  }
  async revoke(projectId: string, id: string): Promise<void> {
    await this.tx
      .update(grants)
      .set({ revokedAt: sql`clock_timestamp()` })
      .where(
        and(
          owner,
          eq(grants.projectId, projectId),
          eq(grants.id, id),
          isNull(grants.revokedAt),
          isNull(grants.retiredAt)
        )
      );
  }
  async receipt(grant: CliGrantRecord, operationId: string): Promise<CliReceiptRecord | null> {
    // 只读同一授权已落库的回执字段。原章来自不可修改的授权，查询不取正文。
    const [row] = await this.tx
      .select(receiptFields)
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
    return row ? mapReceipt(row, grant.chapterId) : null;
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
        time: cursorTime(contributions.createdAt)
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
      items: page.items.map(({ record }) => mapReceipt(record, record.chapterId))
    };
  }
  async contribution(projectId: string, id: string): Promise<CliStoredContribution | null> {
    const [row] = await this.tx
      .select({ ...historyFields, grantId: contributions.grantId, text: contributions.body })
      .from(contributions)
      .innerJoin(grants, historyLink)
      .where(and(historyOwner, eq(contributions.projectId, projectId), eq(contributions.id, id)));
    return row ? { ...mapReceipt(row, row.chapterId), grantId: row.grantId, text: row.text } : null;
  }
  async contribute(
    grant: CliGrantRecord,
    operationId: string,
    input: CliContributionInput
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
            kind: input.kind,
            executor: input.executor ?? null,
            body: input.text,
            source: "external_cli"
          })
          .onConflictDoNothing({ target: [contributions.grantId, contributions.operationId] })
          .returning(receiptFields)
      )
      .catch(async (error: unknown) => {
        if (
          isInsufficientPrivilege(error) &&
          (await this.findById(grant.projectId, grant.id))?.state !== "active"
        )
          throw new DomainError("cli.grant_invalid");
        if (isUniqueViolation(error, "cli_operation_ids_pkey"))
          throw new DomainError("request.idempotency_conflict");
        throw error;
      });
    if (!row) throw new DomainError("request.idempotency_conflict");
    return mapReceipt(row, grant.chapterId);
  }
}
