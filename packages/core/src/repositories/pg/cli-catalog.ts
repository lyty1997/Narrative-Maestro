/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：锁定作者的书目许可，按授权快照和当前可见性返回最少的作品信息。
 */

import { createHash } from "node:crypto";
import { and, desc, eq, isNull, inArray, sql } from "drizzle-orm";
import { z } from "zod";
import { UuidSchema, CliGrantStateSchema } from "@narrative-maestro/shared";
import type { Page, PageQuery } from "../../context.ts";
import { cliCatalogGrants as grants, projects } from "../../db/schema.ts";
import type { DbTransaction } from "../../db/transaction.ts";
import { DomainError } from "../../errors.ts";
import type {
  CliBook,
  CliCatalogInsert,
  CliCatalogRecord,
  CliCatalogRepository,
  CliSearch
} from "../cli-repository.ts";
import {
  tenantId,
  userId,
  preparePair,
  grantBinding,
  sessionFields,
  pairConflict,
  grantState,
  cursorTime,
  before
} from "./cli-common.ts";
import { decodeAndParseCursor, encodeCursor, toPage, PostgresTimestamptzCursorSchema } from "./cursor.ts";

const owner = and(eq(grants.tenantId, tenantId), eq(grants.userId, userId));
const GrantCursor = z.strictObject({
  v: z.literal(1),
  list: z.literal("catalog"),
  sort: z.literal("created_at_desc"),
  created_at: PostgresTimestamptzCursorSchema,
  id: UuidSchema
});
const BookCursor = z.strictObject({
  v: z.literal(1),
  sort: z.literal("updated_at_desc"),
  updated_at: PostgresTimestamptzCursorSchema,
  id: UuidSchema,
  filter: z.hash("sha256")
});
const scope = (ids: readonly string[]) =>
  and(eq(projects.tenantId, tenantId), isNull(projects.deletedAt), inArray(projects.id, [...ids]));
const fields = { id: projects.id, title: projects.title, updatedAt: projects.updatedAt };

export class PgCliCatalogRepository implements CliCatalogRepository {
  constructor(private readonly tx: DbTransaction) {}
  async insert(input: CliCatalogInsert): Promise<void> {
    // 一次锁定所有选中项，避免同一批书被两位调用者按相反顺序加锁。
    const visible = await this.tx
      .select({ id: projects.id })
      .from(projects)
      .where(scope(input.projectIds))
      .orderBy(projects.id)
      .for("share");
    if (visible.length !== input.projectIds.length) throw new DomainError("cli.resource_not_found");
    await preparePair(this.tx, input);
    const session = await sessionFields(this.tx, input.sessionDigest);
    const [created] = await this.tx
      .insert(grants)
      .values({
        ...session,
        id: input.id,
        pairCode: input.pairCode,
        pairSessionId: input.pairSessionId ?? null,
        projectIds: [...input.projectIds]
      })
      .onConflictDoNothing({ target: grants.pairCode })
      .returning({ id: grants.id })
      .catch(pairConflict);
    if (!created) throw new DomainError("cli.pair_used");
  }
  async lockByCode(code: string): Promise<string | null> {
    const where = and(owner, eq(grants.pairCode, code), isNull(grants.revokedAt));
    const [ref] = await this.tx.select({ id: grants.id }).from(grants).where(where);
    if (!ref) return null;
    const [source] = await this.tx.execute(
      sql`SELECT public.cli_lock_source('catalog',NULL,${ref.id}::uuid) AS active`
    );
    if (source?.["active"] !== true) return null;
    const [row] = await this.tx
      .select({ id: grants.id })
      .from(grants)
      .where(and(where, eq(grants.id, ref.id)))
      .for("share");
    return row?.id ?? null;
  }
  private query() {
    return this.tx
      .select({
        id: grants.id,
        projectIds: grants.projectIds,
        createdAt: grants.createdAt,
        expiresAt: grants.expiresAt,
        binding: grantBinding(grants),
        state: grantState(grants).mapWith((v) => CliGrantStateSchema.parse(v)),
        time: cursorTime(grants.createdAt)
      })
      .from(grants);
  }
  async get(id: string): Promise<CliCatalogRecord | null> {
    const [row] = await this.query().where(and(owner, eq(grants.id, id)));
    return row ?? null;
  }
  async list(input: PageQuery): Promise<Page<CliCatalogRecord>> {
    const cursor = input.cursor === undefined ? null : decodeAndParseCursor(input.cursor, GrantCursor);
    // 书目列表没有作品路径。起点必须是本人的原记录，不能拿其他作者的游标跳过自己的许可。
    if (cursor) {
      const [anchor] = await this.tx
        .select({ id: grants.id })
        .from(grants)
        .where(
          and(owner, eq(grants.id, cursor.id), sql`${grants.createdAt} = ${cursor.created_at}::timestamptz`)
        );
      if (!anchor) throw new DomainError("request.invalid_cursor");
    }
    const rows = await this.query()
      .where(and(owner, before(grants, cursor)))
      .orderBy(desc(grants.createdAt), desc(grants.id))
      .limit(input.limit + 1);
    return toPage(rows, input.limit, (r) =>
      encodeCursor({ v: 1, list: "catalog", sort: "created_at_desc", created_at: r.time, id: r.id })
    );
  }
  async revoke(id: string): Promise<void> {
    await this.tx
      .update(grants)
      .set({ revokedAt: sql`clock_timestamp()` })
      .where(and(owner, eq(grants.id, id), isNull(grants.revokedAt)));
  }
  async find(ids: readonly string[], id: string): Promise<CliBook | null> {
    const [row] = await this.tx
      .select(fields)
      .from(projects)
      .where(and(scope(ids), eq(projects.id, id)))
      .for("share");
    return row ?? null;
  }
  async search(grantId: string, ids: readonly string[], input: CliSearch): Promise<Page<CliBook>> {
    // 游标不夹带查询原文或书名。授权范围仍由当前事务过滤，不信任游标提供的权限。
    const filter = createHash("sha256")
      .update(JSON.stringify([grantId, input.q ?? null]))
      .digest("hex");
    const cursor = input.cursor === undefined ? null : decodeAndParseCursor(input.cursor, BookCursor);
    if (cursor && cursor.filter !== filter) throw new DomainError("request.invalid_cursor");
    // READ COMMITTED 下直接排序再等行锁，醒来时可能读到新标题与新时间，却保留旧顺序。
    // 仅在明确选中的匹配集内按固定身份加锁，再按实际返回的更新时间排序和截页。
    const visible = this.tx
      .select(fields)
      .from(projects)
      .where(
        and(
          scope(ids),
          input.q === undefined ? undefined : sql`strpos(${projects.title},${input.q}) > 0`,
          cursor
            ? sql`(${projects.updatedAt},${projects.id}) < (${cursor.updated_at}::timestamptz,${cursor.id}::uuid)`
            : undefined
        )
      )
      .orderBy(projects.id)
      .for("share")
      .as("visible");
    const rows = await this.tx
      .select({
        book: { id: visible.id, title: visible.title, updatedAt: visible.updatedAt },
        time: cursorTime(visible.updatedAt)
      })
      .from(visible)
      .orderBy(desc(visible.updatedAt), desc(visible.id))
      .limit(input.limit + 1);
    const page = toPage(rows, input.limit, (r) =>
      encodeCursor({ v: 1, sort: "updated_at_desc", updated_at: r.time, id: r.book.id, filter })
    );
    return { ...page, items: page.items.map((row) => row.book) };
  }
}
