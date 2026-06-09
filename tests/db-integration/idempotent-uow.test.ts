/**
 * A.07 withIdempotentUnitOfWork 真 PG 集成矩阵：验证三事务编排 + 幂等状态机在真库上的行为。
 * 需 docker PG + db:migrate + db:roles；用 `pnpm test:db` 跑。每个用例造全新 tenant/project/key 自隔离。
 *
 * 覆盖：① 首次执行落库 + 同 key 同 hash 重放命中（不重复执行业务）② 同 key 不同 hash → conflict
 *      ③ processing 未超时 → in_progress ④ DomainError(final) → 抛错不落库 + 重放原失败
 *      ⑤ 未预期错误 → failed_retryable，重试时重新执行。
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import {
  buildSystemDb,
  buildTenantDb,
  createDbClient,
  createIdempotentUnitOfWork,
  createPgTransactions,
  DomainError,
  IdempotencyConflictError,
  IdempotencyInProgressError,
  loadDbPoolConfigFromEnv
} from "@narrative-maestro/core";
import type {
  ChapterRecord,
  DbClient,
  IdempotentUowOptions,
  ProjectInsert,
  TenantContext,
  TenantTransactionFn,
  WithIdempotentUnitOfWork,
  WithSystemTransaction,
  WithTenantTransaction
} from "@narrative-maestro/core";
import { createUuidV7 } from "@narrative-maestro/shared";

const HASH_A = "a".repeat(64);
const HASH_B = "b".repeat(64);

let client: DbClient;
let withTenantTransaction: WithTenantTransaction;
let withSystemTransaction: WithSystemTransaction;
let withIdempotentUnitOfWork: WithIdempotentUnitOfWork;

beforeAll(async () => {
  client = await createDbClient(loadDbPoolConfigFromEnv(process.env));
  const tx = createPgTransactions({ client, buildTenantDb, buildSystemDb });
  withTenantTransaction = tx.withTenantTransaction;
  withSystemTransaction = tx.withSystemTransaction;
  withIdempotentUnitOfWork = createIdempotentUnitOfWork({
    withTenantTransaction: tx.withTenantTransaction
  }).withIdempotentUnitOfWork;
});

afterAll(async () => {
  await client.close();
});

// 造 user（裸 SQL）+ tenant（走 repo），返回 TenantContext。
async function seedTenant(): Promise<TenantContext> {
  const userId = createUuidV7();
  const tenantId = createUuidV7();
  await client.system`insert into users (id, email) values (${userId}, ${`${userId}@test.local`})`;
  await withSystemTransaction((sys) =>
    sys.tenants.insertTenantWithOwner({
      id: tenantId,
      name: `t-${tenantId.slice(0, 8)}`,
      ownerUserId: userId
    })
  );
  return { tenantId, userId };
}

// 章节需先有 project（chapters.project_id FK）。
async function seedProject(ctx: TenantContext): Promise<string> {
  const id = createUuidV7();
  const insert: ProjectInsert = {
    id,
    tenantId: ctx.tenantId,
    title: "测试项目",
    templateId: "xuanhuan",
    guidanceLevel: "balanced",
    autoAdvance: false,
    monthlyCostLimitMicrounits: 30_000_000,
    gitRepoPath: `repos/${id}`
  };
  await withTenantTransaction(ctx, (db) => db.projects.insertProject(insert));
  return id;
}

// 业务回调：插一章 + append chapter.created（同 tx2 原子提交）。
function chapterFn(
  ctx: TenantContext,
  projectId: string,
  chapterId: string,
  chapterNumber: number,
  title: string
): TenantTransactionFn<ChapterRecord> {
  return async (tx) => {
    const chapter = await tx.chapters.insertChapter({
      id: chapterId,
      tenantId: ctx.tenantId,
      projectId,
      chapterNumber,
      title
    });
    await tx.eventStore.append({
      tenantId: ctx.tenantId,
      projectId,
      kind: "chapter.created",
      actorType: "user",
      actorId: ctx.userId,
      entityRef: { kind: "chapter", id: chapterId },
      payload: { title }
    });
    return chapter;
  };
}

function makeOpts(key: string, requestHash: string, resourceId: string): IdempotentUowOptions<ChapterRecord> {
  return {
    operationType: "chapter.create",
    idempotencyKey: key,
    requestHash,
    successStatus: 201,
    resourceType: "chapter",
    resourceId,
    // 注入的快照序列化器（A.08 真实会注入 domain→wire mapper）：产出 JSON-safe 资源快照。
    toSnapshot: (c) => ({ id: c.id, chapter_number: c.chapterNumber, title: c.title })
  };
}

async function countChapters(ctx: TenantContext, projectId: string): Promise<number> {
  const page = await withTenantTransaction(ctx, (db) => db.chapters.listChapters(projectId, { limit: 50 }));
  return page.items.length;
}

describe("A.07 withIdempotentUnitOfWork 真 PG", () => {
  it("首次执行落库 + 同 key 同 hash 重放命中（业务只发生一次）", async () => {
    const ctx = await seedTenant();
    const projectId = await seedProject(ctx);
    const key = `chapter.create:${createUuidV7()}`;
    const chapterId = createUuidV7();

    const fn1 = vi.fn(chapterFn(ctx, projectId, chapterId, 1, "第一章"));
    const out1 = await withIdempotentUnitOfWork(ctx, makeOpts(key, HASH_A, chapterId), fn1);
    if (out1.replayed) throw new Error("期望首次执行（replayed=false）");
    expect(out1.result.id).toBe(chapterId);
    expect(fn1).toHaveBeenCalledOnce();

    // 重放：fn 不应再跑（若跑会插第二章 → 计数变 2）。
    const fn2 = vi.fn(chapterFn(ctx, projectId, createUuidV7(), 2, "第二章"));
    const out2 = await withIdempotentUnitOfWork(ctx, makeOpts(key, HASH_A, chapterId), fn2);
    expect(out2.replayed).toBe(true);
    if (out2.replayed) {
      expect(out2.responseStatus).toBe(201);
      expect(out2.responseBody).toEqual({ id: chapterId, chapter_number: 1, title: "第一章" });
    }
    expect(fn2).not.toHaveBeenCalled();
    expect(await countChapters(ctx, projectId)).toBe(1);
  });

  it("同 key 不同 request_hash → IdempotencyConflictError（不执行业务）", async () => {
    const ctx = await seedTenant();
    const projectId = await seedProject(ctx);
    const key = `chapter.create:${createUuidV7()}`;
    const chapterId = createUuidV7();
    await withIdempotentUnitOfWork(
      ctx,
      makeOpts(key, HASH_A, chapterId),
      chapterFn(ctx, projectId, chapterId, 1, "第一章")
    );

    const fnConflict = vi.fn(chapterFn(ctx, projectId, createUuidV7(), 2, "第二章"));
    await expect(
      withIdempotentUnitOfWork(ctx, makeOpts(key, HASH_B, createUuidV7()), fnConflict)
    ).rejects.toBeInstanceOf(IdempotencyConflictError);
    expect(fnConflict).not.toHaveBeenCalled();
    expect(await countChapters(ctx, projectId)).toBe(1);
  });

  it("processing 未超时 → IdempotencyInProgressError", async () => {
    const ctx = await seedTenant();
    const projectId = await seedProject(ctx);
    const key = `chapter.create:${createUuidV7()}`;
    // 直接 seed 一个已提交、未超时的 processing 行（模拟前一次请求仍在执行）。
    await withTenantTransaction(ctx, (db) =>
      db.idempotency.begin({
        tenantId: ctx.tenantId,
        userId: ctx.userId,
        operationType: "chapter.create",
        idempotencyKey: key,
        requestHash: HASH_A,
        expiresAt: new Date(Date.now() + 10 * 60 * 1000)
      })
    );
    const fn = vi.fn(chapterFn(ctx, projectId, createUuidV7(), 1, "x"));
    await expect(
      withIdempotentUnitOfWork(ctx, makeOpts(key, HASH_A, createUuidV7()), fn)
    ).rejects.toBeInstanceOf(IdempotencyInProgressError);
    expect(fn).not.toHaveBeenCalled();
    expect(await countChapters(ctx, projectId)).toBe(0);
  });

  it("业务 DomainError(final) → 抛错且不落库；同 key 同 hash 重放原失败", async () => {
    const ctx = await seedTenant();
    const projectId = await seedProject(ctx);
    const key = `chapter.create:${createUuidV7()}`;
    const chapterId = createUuidV7();

    await expect(
      withIdempotentUnitOfWork(ctx, makeOpts(key, HASH_A, chapterId), () =>
        Promise.reject(new DomainError("chapter.number_conflict", { params: { chapter_number: 1 } }))
      )
    ).rejects.toBeInstanceOf(DomainError);
    expect(await countChapters(ctx, projectId)).toBe(0); // 业务回滚

    const fn2 = vi.fn(chapterFn(ctx, projectId, chapterId, 1, "x"));
    const out = await withIdempotentUnitOfWork(ctx, makeOpts(key, HASH_A, chapterId), fn2);
    expect(out.replayed).toBe(true);
    if (out.replayed) {
      expect(out.responseStatus).toBe(409);
      expect(out.responseBody).toEqual({
        error_code: "chapter.number_conflict",
        params: { chapter_number: 1 }
      });
    }
    expect(fn2).not.toHaveBeenCalled();
  });

  it("业务未预期错误 → failed_retryable；同 key 同 hash 重试时重新执行", async () => {
    const ctx = await seedTenant();
    const projectId = await seedProject(ctx);
    const key = `chapter.create:${createUuidV7()}`;
    const chapterId = createUuidV7();

    await expect(
      withIdempotentUnitOfWork(ctx, makeOpts(key, HASH_A, chapterId), () => Promise.reject(new Error("boom")))
    ).rejects.toThrow("boom");
    expect(await countChapters(ctx, projectId)).toBe(0);

    // 同 key 同 hash 重试：reclaim → started → 重新执行（这次成功）。
    const fn2 = vi.fn(chapterFn(ctx, projectId, chapterId, 1, "重试成功"));
    const out = await withIdempotentUnitOfWork(ctx, makeOpts(key, HASH_A, chapterId), fn2);
    expect(out.replayed).toBe(false);
    expect(fn2).toHaveBeenCalledOnce();
    expect(await countChapters(ctx, projectId)).toBe(1);
  });
});
