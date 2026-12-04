/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：使用真实 PostgreSQL 验证幂等跨存储工作单元的事务、权限与回归边界。
 */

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
  ConflictDomainError,
  createDbClient,
  createIdempotentUnitOfWork,
  createPgTransactions,
  DomainError,
  IdempotencyConflictError,
  IdempotencyInProgressError,
  IdempotencyOperationContextError,
  IdempotencyResultProjectionError,
  loadDbPoolConfigFromEnv,
  RepositoryConflictError,
  SnapshotSerializationError
} from "@narrative-maestro/core";
import type {
  ChapterRecord,
  CompensateEffectFn,
  DbClient,
  IdempotentUowFn,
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
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
interface RecoveryContext {
  readonly v: 1;
  readonly resource_id: string;
}
function decodeRecoveryContext(value: unknown): RecoveryContext {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error("operation context 须为 object");
  }
  if (
    Object.keys(value).sort().join(",") !== "resource_id,v" ||
    !("v" in value) ||
    value.v !== 1 ||
    !("resource_id" in value) ||
    typeof value.resource_id !== "string" ||
    !UUID_RE.test(value.resource_id)
  ) {
    throw new Error("operation context 非严格 v1");
  }
  return { v: 1, resource_id: value.resource_id };
}

let client: DbClient;
let withTenantTransaction: WithTenantTransaction;
let withSystemTransaction: WithSystemTransaction;
let withIdempotentUnitOfWork: WithIdempotentUnitOfWork;
const defaultVolumeByProject = new Map<string, string>();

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

// 章节需先有 project + 真实默认卷（chapters.volume_id 为非空复合 FK）。
async function seedProject(ctx: TenantContext): Promise<string> {
  const id = createUuidV7();
  const volumeId = createUuidV7();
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
  await withTenantTransaction(ctx, async (db) => {
    await db.projects.insertProject(insert);
    await db.volumes.insertVolume({
      id: volumeId,
      tenantId: ctx.tenantId,
      projectId: id,
      volumeNumber: 1,
      title: "第一卷",
      goal: "",
      conflict: "",
      climax: "",
      hook: "",
      chapterRange: "[1,100001)",
      relatedPlotlines: [],
      metadata: {}
    });
  });
  defaultVolumeByProject.set(id, volumeId);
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
    const volumeId = defaultVolumeByProject.get(projectId);
    if (volumeId === undefined) throw new Error(`project ${projectId} 缺默认卷 fixture`);
    const chapter = await tx.chapters.insertChapter({
      id: chapterId,
      tenantId: ctx.tenantId,
      projectId,
      volumeId,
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
    resourceIdOf: () => resourceId,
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

  it("#94 tx2 服务端已提交但事务调用方收到错误 → 失败 CAS 重读 succeeded 并直接 replay", async () => {
    const ctx = await seedTenant();
    const projectId = await seedProject(ctx);
    const key = `chapter.create:${createUuidV7()}`;
    const chapterId = createUuidV7();
    const commitResponseError = new Error("injected connection loss after server commit");
    let transactionCalls = 0;
    const ambiguousCommitTransaction: WithTenantTransaction = async (transactionCtx, fn) => {
      transactionCalls += 1;
      const call = transactionCalls;
      const result = await withTenantTransaction(transactionCtx, fn);
      // 真实 transaction 已 resolve（即 COMMIT 完成）后才向 UoW 注入客户端侧错误，精确模拟 ambiguous commit。
      if (call === 2) throw commitResponseError;
      return result;
    };
    const ambiguousUow = createIdempotentUnitOfWork({
      withTenantTransaction: ambiguousCommitTransaction
    }).withIdempotentUnitOfWork;
    const business = vi.fn(chapterFn(ctx, projectId, chapterId, 1, "已提交但响应断线"));

    const recoveredCurrentCall = await ambiguousUow(ctx, makeOpts(key, HASH_A, chapterId), business);
    expect(recoveredCurrentCall).toEqual({
      replayed: true,
      responseStatus: 201,
      responseBody: { id: chapterId, chapter_number: 1, title: "已提交但响应断线" }
    });
    expect(business).toHaveBeenCalledOnce();
    expect(await countChapters(ctx, projectId)).toBe(1);

    const retryBusiness = vi.fn(chapterFn(ctx, projectId, createUuidV7(), 2, "不应执行"));
    const retry = await ambiguousUow(ctx, makeOpts(key, HASH_A, chapterId), retryBusiness);
    expect(retry).toEqual(recoveredCurrentCall);
    expect(retryBusiness).not.toHaveBeenCalled();

    const rows = await client.system<{ status: string; response_status: number | null }[]>`
      select status, response_status
      from idempotency_keys
      where tenant_id = ${ctx.tenantId}
        and user_id = ${ctx.userId}
        and idempotency_key = ${key}
    `;
    expect(rows).toEqual([{ status: "succeeded", response_status: 201 }]);
  });

  it("#94 tx2 已提交后即使客户端侧错误被分类为 final，也不得补偿已成功的外部副作用", async () => {
    const ctx = await seedTenant();
    const projectId = await seedProject(ctx);
    const key = `chapter.create:${createUuidV7()}`;
    const chapterId = createUuidV7();
    let transactionCalls = 0;
    const ambiguousFinalTransaction: WithTenantTransaction = async (transactionCtx, fn) => {
      transactionCalls += 1;
      const call = transactionCalls;
      const result = await withTenantTransaction(transactionCtx, fn);
      if (call === 2) {
        throw new DomainError("chapter.number_conflict", { params: { chapter_number: 1 } });
      }
      return result;
    };
    const ambiguousUow = createIdempotentUnitOfWork({
      withTenantTransaction: ambiguousFinalTransaction
    }).withIdempotentUnitOfWork;
    const externalEffect = vi.fn((): Promise<{ sha: string }> => Promise.resolve({ sha: "kept" }));
    const compensate = vi.fn<CompensateEffectFn<{ sha: string }>>(() => Promise.resolve());
    const onFinalFailure = vi.fn(() => Promise.resolve());
    const opts: IdempotentUowOptions<ChapterRecord, { sha: string }> = {
      ...makeOpts(key, HASH_A, chapterId),
      externalEffect,
      compensateExternalEffect: compensate,
      onFinalFailure
    };

    const outcome = await ambiguousUow(
      ctx,
      opts,
      chapterFn(ctx, projectId, chapterId, 1, "终态成功不可补偿")
    );
    expect(outcome).toEqual({
      replayed: true,
      responseStatus: 201,
      responseBody: { id: chapterId, chapter_number: 1, title: "终态成功不可补偿" }
    });
    expect(externalEffect).toHaveBeenCalledOnce();
    expect(compensate).not.toHaveBeenCalled();
    expect(onFinalFailure).not.toHaveBeenCalled();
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

  it("ConflictDomainError(final) → 首次抛出；同 key replay 冻结首次 params + current", async () => {
    const ctx = await seedTenant();
    const key = `chapter.publish:${createUuidV7()}`;
    const chapterId = createUuidV7();
    const params = {
      chapter_id: chapterId,
      expected_revision: 6,
      actual_revision: 7
    };
    const current = {
      id: chapterId,
      revision: 7,
      status: "DRAFT",
      title: "首次冲突快照"
    };
    const conflict = new ConflictDomainError("chapter.revision_conflict", current, { params });

    await expect(
      withIdempotentUnitOfWork(ctx, makeOpts(key, HASH_A, chapterId), () => Promise.reject(conflict))
    ).rejects.toBe(conflict);

    // 首次失败落库后，调用方手里的对象即使变化，replay 也必须返回当时持久化的快照，不得引用内存对象或重读现状。
    params.actual_revision = 8;
    current.revision = 8;
    current.title = "后续现状";

    const fn = vi.fn(chapterFn(ctx, createUuidV7(), chapterId, 1, "不该执行"));
    const replay = await withIdempotentUnitOfWork(ctx, makeOpts(key, HASH_A, chapterId), fn);
    expect(replay.replayed).toBe(true);
    if (replay.replayed) {
      expect(replay.responseStatus).toBe(409);
      expect(replay.responseBody).toEqual({
        error_code: "chapter.revision_conflict",
        params: {
          chapter_id: chapterId,
          expected_revision: 6,
          actual_revision: 7
        },
        current: {
          id: chapterId,
          revision: 7,
          status: "DRAFT",
          title: "首次冲突快照"
        }
      });
    }
    expect(fn).not.toHaveBeenCalled();
  });

  it("普通 DomainError 误用 ConflictErrorCode → replay fail closed 为 final system.unknown/500", async () => {
    const ctx = await seedTenant();
    const key = `chapter.publish:${createUuidV7()}`;
    const chapterId = createUuidV7();
    const malformedConflict = new DomainError("chapter.revision_conflict", {
      params: { chapter_id: chapterId, expected_revision: 1, actual_revision: 2 }
    });

    await expect(
      withIdempotentUnitOfWork(ctx, makeOpts(key, HASH_A, chapterId), () => Promise.reject(malformedConflict))
    ).rejects.toBe(malformedConflict);

    const fn = vi.fn(chapterFn(ctx, createUuidV7(), chapterId, 1, "不该执行"));
    const replay = await withIdempotentUnitOfWork(ctx, makeOpts(key, HASH_A, chapterId), fn);
    expect(replay.replayed).toBe(true);
    if (replay.replayed) {
      expect(replay.responseStatus).toBe(500);
      expect(replay.responseBody).toEqual({ error_code: "system.unknown", params: {} });
    }
    expect(fn).not.toHaveBeenCalled();
  });

  it("漏翻译的 RepositoryConflictError(ConflictErrorCode) → replay fail closed 为 final system.unknown/500", async () => {
    const ctx = await seedTenant();
    const key = `chapter.publish:${createUuidV7()}`;
    const chapterId = createUuidV7();
    const untranslatedConflict = new RepositoryConflictError(
      "chapter.git_ref_conflict",
      "模拟 service 漏翻译 repository 冲突"
    );

    await expect(
      withIdempotentUnitOfWork(ctx, makeOpts(key, HASH_A, chapterId), () =>
        Promise.reject(untranslatedConflict)
      )
    ).rejects.toBe(untranslatedConflict);

    const fn = vi.fn(chapterFn(ctx, createUuidV7(), chapterId, 1, "不该执行"));
    const replay = await withIdempotentUnitOfWork(ctx, makeOpts(key, HASH_A, chapterId), fn);
    expect(replay.replayed).toBe(true);
    if (replay.replayed) {
      expect(replay.responseStatus).toBe(500);
      expect(replay.responseBody).toEqual({ error_code: "system.unknown", params: {} });
    }
    expect(fn).not.toHaveBeenCalled();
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

// A.11-P1（#20）：tx1(begin) 与 tx2(业务) 之间的外部副作用钩子。验证「先持久化幂等行→做外部副作用→再原子业务写」的
// 编排：产出透传、只跑一次、replay 不重跑（不重复副作用）、钩子失败的 retryable/final 两条分流。
describe("A.11-P1 外部副作用钩子（tx1/tx2 之间）", () => {
  it("钩子产出值透传给业务回调 + 钩子只执行一次（成功路径）", async () => {
    const ctx = await seedTenant();
    const projectId = await seedProject(ctx);
    const key = `chapter.create:${createUuidV7()}`;
    const chapterId = createUuidV7();
    const hook = vi.fn((): Promise<{ sha: string }> => Promise.resolve({ sha: "abc123" }));
    const opts: IdempotentUowOptions<ChapterRecord, { sha: string }> = {
      operationType: "chapter.create",
      idempotencyKey: key,
      requestHash: HASH_A,
      successStatus: 201,
      resourceType: "chapter",
      resourceIdOf: () => chapterId,
      toSnapshot: (c) => ({ id: c.id }),
      externalEffect: hook
    };
    const businessFn = chapterFn(ctx, projectId, chapterId, 1, "钩子章");
    let capturedSha: string | null = null;

    const out = await withIdempotentUnitOfWork(ctx, opts, async (tx, effect) => {
      capturedSha = effect.sha; // 验证钩子产出透传到业务回调
      return businessFn(tx);
    });

    expect(out.replayed).toBe(false);
    expect(hook).toHaveBeenCalledOnce();
    expect(capturedSha).toBe("abc123");
    expect(await countChapters(ctx, projectId)).toBe(1);
  });

  it("重放命中不执行钩子（避免重复副作用）", async () => {
    const ctx = await seedTenant();
    const projectId = await seedProject(ctx);
    const key = `chapter.create:${createUuidV7()}`;
    const chapterId = createUuidV7();
    const hook = vi.fn((): Promise<void> => Promise.resolve());
    const opts: IdempotentUowOptions<ChapterRecord, void> = {
      operationType: "chapter.create",
      idempotencyKey: key,
      requestHash: HASH_A,
      successStatus: 201,
      resourceType: "chapter",
      resourceIdOf: () => chapterId,
      toSnapshot: (c) => ({ id: c.id }),
      externalEffect: hook
    };

    const out1 = await withIdempotentUnitOfWork(ctx, opts, chapterFn(ctx, projectId, chapterId, 1, "第一章"));
    expect(out1.replayed).toBe(false);
    expect(hook).toHaveBeenCalledOnce();

    // 同 key 同 hash 重放：直接回快照，钩子不再跑（fn 若跑会插第二章 → 计数变 2）。
    const out2 = await withIdempotentUnitOfWork(
      ctx,
      opts,
      chapterFn(ctx, projectId, createUuidV7(), 2, "第二章")
    );
    expect(out2.replayed).toBe(true);
    expect(hook).toHaveBeenCalledOnce();
    expect(await countChapters(ctx, projectId)).toBe(1);
  });

  it("钩子抛错（非 DomainError）→ failed_retryable，业务不落库；同 key 重试重新执行钩子+业务", async () => {
    const ctx = await seedTenant();
    const projectId = await seedProject(ctx);
    const key = `chapter.create:${createUuidV7()}`;
    const chapterId = createUuidV7();
    const hook = vi.fn((): Promise<void> => Promise.resolve());
    hook.mockRejectedValueOnce(new Error("gitea down")); // 仅首次抛错，重试回落基础实现（resolve）
    const opts: IdempotentUowOptions<ChapterRecord, void> = {
      operationType: "chapter.create",
      idempotencyKey: key,
      requestHash: HASH_A,
      successStatus: 201,
      resourceType: "chapter",
      resourceIdOf: () => chapterId,
      toSnapshot: (c) => ({ id: c.id }),
      externalEffect: hook
    };
    const fn = vi.fn(chapterFn(ctx, projectId, chapterId, 1, "重试成功"));

    await expect(withIdempotentUnitOfWork(ctx, opts, fn)).rejects.toThrow("gitea down");
    expect(fn).not.toHaveBeenCalled(); // 钩子先于 tx2，钩子失败 → 业务回调根本没跑
    expect(await countChapters(ctx, projectId)).toBe(0);

    // 同 key 同 hash 重试：generic error → failed_retryable → reclaim → started → 钩子重跑(成功)+业务执行。
    const out = await withIdempotentUnitOfWork(ctx, opts, fn);
    expect(out.replayed).toBe(false);
    expect(hook).toHaveBeenCalledTimes(2);
    expect(fn).toHaveBeenCalledOnce();
    expect(await countChapters(ctx, projectId)).toBe(1);
  });

  it("钩子抛 DomainError(final) → failed_final，业务不落库；同 key 重放原失败", async () => {
    const ctx = await seedTenant();
    const projectId = await seedProject(ctx);
    const key = `chapter.create:${createUuidV7()}`;
    const chapterId = createUuidV7();
    const hook = vi.fn((): Promise<void> =>
      Promise.reject(new DomainError("gitea.version_not_found", { params: { git_ref: "deadbeef" } }))
    );
    const opts: IdempotentUowOptions<ChapterRecord, void> = {
      operationType: "chapter.create",
      idempotencyKey: key,
      requestHash: HASH_A,
      successStatus: 201,
      resourceType: "chapter",
      resourceIdOf: () => chapterId,
      toSnapshot: (c) => ({ id: c.id }),
      externalEffect: hook
    };
    const fn = vi.fn(chapterFn(ctx, projectId, chapterId, 1, "不该执行"));

    await expect(withIdempotentUnitOfWork(ctx, opts, fn)).rejects.toBeInstanceOf(DomainError);
    expect(fn).not.toHaveBeenCalled();
    expect(await countChapters(ctx, projectId)).toBe(0);

    // 同 key 同 hash → 重放原失败（DomainError final → failed_final），钩子/业务都不再跑。
    const out = await withIdempotentUnitOfWork(ctx, opts, fn);
    expect(out.replayed).toBe(true);
    if (out.replayed) {
      expect(out.responseStatus).toBe(404);
      expect(out.responseBody).toEqual({
        error_code: "gitea.version_not_found",
        params: { git_ref: "deadbeef" }
      });
    }
    expect(hook).toHaveBeenCalledOnce();
    expect(fn).not.toHaveBeenCalled();
  });

  it("钩子成功但 tx2 抛错（PG 抖动/崩溃）→ failed_retryable；同 key 重试钩子重跑 + 业务自愈（§3.5-③ 前置）", async () => {
    const ctx = await seedTenant();
    const projectId = await seedProject(ctx);
    const key = `chapter.create:${createUuidV7()}`;
    const chapterId = createUuidV7();
    const hook = vi.fn((): Promise<{ sha: string }> => Promise.resolve({ sha: "cafe" }));
    const opts: IdempotentUowOptions<ChapterRecord, { sha: string }> = {
      operationType: "chapter.create",
      idempotencyKey: key,
      requestHash: HASH_A,
      successStatus: 201,
      resourceType: "chapter",
      resourceIdOf: () => chapterId,
      toSnapshot: (c) => ({ id: c.id }),
      externalEffect: hook
    };

    // 第一次：钩子成功（外部副作用已发生）但 tx2 业务回调抛 generic 错 → tx2 回滚 + failed_retryable（不删幂等行）。
    // 这是钩子引入后最贴近生产 publish 失败形态的组合，也是 §3.5-③「commit 已发生、PG 未变 → 同 key 自愈」的前置。
    const failingFn: IdempotentUowFn<ChapterRecord, { sha: string }> = () =>
      Promise.reject(new Error("pg blip"));
    await expect(withIdempotentUnitOfWork(ctx, opts, failingFn)).rejects.toThrow("pg blip");
    expect(hook).toHaveBeenCalledOnce(); // 副作用已发生
    expect(await countChapters(ctx, projectId)).toBe(0); // tx2 回滚，无业务行

    // 同 key 同 hash 重试：failed_retryable → reclaim → started → 钩子重跑 + 业务成功（验证 retryable 而非 final）。
    let reentrySha: string | null = null;
    const okFn: IdempotentUowFn<ChapterRecord, { sha: string }> = (tx, effect) => {
      reentrySha = effect.sha; // 重入后钩子产出仍正确透传给业务回调
      return chapterFn(ctx, projectId, chapterId, 1, "自愈成功")(tx);
    };
    const out = await withIdempotentUnitOfWork(ctx, opts, okFn);
    expect(out.replayed).toBe(false);
    expect(reentrySha).toBe("cafe");
    expect(hook).toHaveBeenCalledTimes(2); // 钩子在重入后重跑（非 final、未消费 key）
    expect(await countChapters(ctx, projectId)).toBe(1);
  });

  it("begin=conflict（同 key 不同 hash）→ 不执行钩子", async () => {
    const ctx = await seedTenant();
    const projectId = await seedProject(ctx);
    const key = `chapter.create:${createUuidV7()}`;
    const chapterId = createUuidV7();
    const hook = vi.fn((): Promise<void> => Promise.resolve());
    const opts: IdempotentUowOptions<ChapterRecord, void> = {
      operationType: "chapter.create",
      idempotencyKey: key,
      requestHash: HASH_A,
      successStatus: 201,
      resourceType: "chapter",
      resourceIdOf: () => chapterId,
      toSnapshot: (c) => ({ id: c.id }),
      externalEffect: hook
    };
    // 先用 HASH_A 占位成功一次（钩子跑 1 次），再清计数。
    await withIdempotentUnitOfWork(ctx, opts, chapterFn(ctx, projectId, chapterId, 1, "占位"));
    hook.mockClear();

    // 同 key 不同 hash（HASH_B）→ conflict：早退发生在钩子之前，钩子不应触发（钉死「钩子仅 started 才跑」）。
    const optsB: IdempotentUowOptions<ChapterRecord, void> = {
      ...opts,
      requestHash: HASH_B,
      resourceIdOf: () => createUuidV7()
    };
    await expect(
      withIdempotentUnitOfWork(ctx, optsB, chapterFn(ctx, projectId, createUuidV7(), 2, "x"))
    ).rejects.toBeInstanceOf(IdempotencyConflictError);
    expect(hook).not.toHaveBeenCalled();
  });

  it("begin=in_progress（processing 未超时）→ 不执行钩子", async () => {
    const ctx = await seedTenant();
    const projectId = await seedProject(ctx);
    const key = `chapter.create:${createUuidV7()}`;
    const chapterId = createUuidV7();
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
    const hook = vi.fn((): Promise<void> => Promise.resolve());
    const opts: IdempotentUowOptions<ChapterRecord, void> = {
      operationType: "chapter.create",
      idempotencyKey: key,
      requestHash: HASH_A,
      successStatus: 201,
      resourceType: "chapter",
      resourceIdOf: () => chapterId,
      toSnapshot: (c) => ({ id: c.id }),
      externalEffect: hook
    };
    await expect(
      withIdempotentUnitOfWork(ctx, opts, chapterFn(ctx, projectId, chapterId, 1, "x"))
    ).rejects.toBeInstanceOf(IdempotencyInProgressError);
    expect(hook).not.toHaveBeenCalled();
  });
});

describe("#73 不可变 operation_context + 实际 resource_id", () => {
  function recoveryOpts(
    key: string,
    candidate: RecoveryContext,
    hook: (ctx: TenantContext, operationContext: RecoveryContext) => Promise<RecoveryContext>,
    decode: (value: unknown) => RecoveryContext = decodeRecoveryContext
  ): IdempotentUowOptions<ChapterRecord, RecoveryContext, RecoveryContext> {
    return {
      operationType: "project.create",
      idempotencyKey: key,
      requestHash: HASH_A,
      successStatus: 201,
      resourceType: "chapter",
      resourceIdOf: (chapter) => chapter.id,
      toSnapshot: (chapter) => ({ id: chapter.id }),
      operationContext: {
        initialValue: candidate,
        decode
      },
      externalEffect: hook
    };
  }

  it("retryable reclaim 忽略新候选并复用首次 context；resource_id 取 tx2 实际结果", async () => {
    const ctx = await seedTenant();
    const projectId = await seedProject(ctx);
    const key = `project.create:${createUuidV7()}`;
    const firstContext: RecoveryContext = { v: 1, resource_id: createUuidV7() };
    const retryCandidate: RecoveryContext = { v: 1, resource_id: createUuidV7() };
    const seen: string[] = [];
    let calls = 0;
    const hook = vi.fn((_ctx: TenantContext, operationContext: RecoveryContext) => {
      seen.push(operationContext.resource_id);
      calls += 1;
      if (calls === 1) return Promise.reject(new Error("external transient"));
      return Promise.resolve(operationContext);
    });
    const business: IdempotentUowFn<ChapterRecord, RecoveryContext> = (tx, effect) =>
      chapterFn(ctx, projectId, effect.resource_id, 1, "恢复身份")(tx);

    await expect(
      withIdempotentUnitOfWork<ChapterRecord, RecoveryContext, RecoveryContext>(
        ctx,
        recoveryOpts(key, firstContext, hook),
        business
      )
    ).rejects.toThrow("external transient");

    const out = await withIdempotentUnitOfWork<ChapterRecord, RecoveryContext, RecoveryContext>(
      ctx,
      recoveryOpts(key, retryCandidate, hook),
      business
    );
    if (out.replayed) throw new Error("retryable reclaim 应重新执行");
    expect(out.result.id).toBe(firstContext.resource_id);
    expect(seen).toEqual([firstContext.resource_id, firstContext.resource_id]);
    expect(seen).not.toContain(retryCandidate.resource_id);

    const rows = await client.system<
      { operation_context: unknown; resource_id: string | null; status: string }[]
    >`
      select operation_context, resource_id, status
      from idempotency_keys
      where tenant_id = ${ctx.tenantId} and user_id = ${ctx.userId} and idempotency_key = ${key}
    `;
    expect(rows[0]).toEqual({
      operation_context: firstContext,
      resource_id: firstContext.resource_id,
      status: "succeeded"
    });

    await expect(
      client.system`
        update idempotency_keys
        set operation_context = jsonb_build_object(
          'v', ${retryCandidate.v}::integer,
          'resource_id', ${retryCandidate.resource_id}::text
        )
        where tenant_id = ${ctx.tenantId} and user_id = ${ctx.userId} and idempotency_key = ${key}
      `
    ).rejects.toThrow(/operation_context is immutable/);
  });

  it.each([
    { label: "缺失", stored: undefined },
    { label: "损坏", stored: { v: 2, resource_id: createUuidV7() } }
  ] as const)("历史 retryable context $label → final system.unknown，不执行副作用", async ({ stored }) => {
    const ctx = await seedTenant();
    const projectId = await seedProject(ctx);
    const key = `project.create:${createUuidV7()}`;
    const seeded = await withTenantTransaction(ctx, (db) =>
      db.idempotency.begin({
        tenantId: ctx.tenantId,
        userId: ctx.userId,
        operationType: "project.create",
        idempotencyKey: key,
        requestHash: HASH_A,
        ...(stored === undefined ? {} : { operationContext: stored }),
        expiresAt: new Date(Date.now() + 60_000)
      })
    );
    if (seeded.kind !== "started") throw new Error("fixture 幂等行应首次 started");
    await withTenantTransaction(ctx, (db) =>
      db.idempotency.markFailedRetryable({
        id: seeded.record.id,
        responseStatus: 500,
        responseBody: { error_code: "system.unknown", params: {} },
        errorCode: "system.unknown"
      })
    );

    const onBackgroundError = vi.fn();
    const guardedUow = createIdempotentUnitOfWork({
      withTenantTransaction,
      onBackgroundError
    }).withIdempotentUnitOfWork;
    const hook = vi.fn((_ctx: TenantContext, operationContext: RecoveryContext): Promise<RecoveryContext> =>
      Promise.resolve(operationContext)
    );
    const opts = recoveryOpts(key, { v: 1, resource_id: createUuidV7() }, hook);
    const fn: IdempotentUowFn<ChapterRecord, RecoveryContext> = (tx, effect) =>
      chapterFn(ctx, projectId, effect.resource_id, 1, "不应执行")(tx);

    await expect(
      guardedUow<ChapterRecord, RecoveryContext, RecoveryContext>(ctx, opts, fn)
    ).rejects.toBeInstanceOf(IdempotencyOperationContextError);
    expect(hook).not.toHaveBeenCalled();
    expect(onBackgroundError).toHaveBeenCalledOnce();
    expect(onBackgroundError.mock.calls[0]?.[0]).toBe("idempotency.operationContext");

    const replay = await guardedUow<ChapterRecord, RecoveryContext, RecoveryContext>(ctx, opts, fn);
    expect(replay).toEqual({
      replayed: true,
      responseStatus: 500,
      responseBody: { error_code: "system.unknown", params: {} }
    });
    expect(hook).not.toHaveBeenCalled();
  });

  it("历史 succeeded 行 context 为空仍直接 replay，不触发 decoder/副作用", async () => {
    const ctx = await seedTenant();
    const key = `project.create:${createUuidV7()}`;
    const begun = await withTenantTransaction(ctx, (db) =>
      db.idempotency.begin({
        tenantId: ctx.tenantId,
        userId: ctx.userId,
        operationType: "project.create",
        idempotencyKey: key,
        requestHash: HASH_A,
        expiresAt: new Date(Date.now() + 60_000)
      })
    );
    if (begun.kind !== "started") throw new Error("fixture 幂等行应首次 started");
    const resourceId = createUuidV7();
    await withTenantTransaction(ctx, (db) =>
      db.idempotency.markSucceeded({
        id: begun.record.id,
        responseStatus: 201,
        responseBody: { id: resourceId },
        resourceType: "project",
        resourceId
      })
    );
    const hook = vi.fn((_ctx: TenantContext, operationContext: RecoveryContext): Promise<RecoveryContext> =>
      Promise.resolve(operationContext)
    );
    const decoder = vi.fn(decodeRecoveryContext);
    const opts = recoveryOpts(key, { v: 1, resource_id: createUuidV7() }, hook, decoder);

    await expect(
      withIdempotentUnitOfWork<ChapterRecord, RecoveryContext, RecoveryContext>(ctx, opts, () =>
        Promise.reject(new Error("不应执行"))
      )
    ).resolves.toEqual({
      replayed: true,
      responseStatus: 201,
      responseBody: { id: resourceId }
    });
    expect(decoder).not.toHaveBeenCalled();
    expect(hook).not.toHaveBeenCalled();
  });

  it("project.create 的 operation_context 必须是至多 4 KiB 的 JSON object", async () => {
    const ctx = await seedTenant();
    await expect(
      withTenantTransaction(ctx, (db) =>
        db.idempotency.begin({
          tenantId: ctx.tenantId,
          userId: ctx.userId,
          operationType: "project.create",
          idempotencyKey: `project.create:${createUuidV7()}`,
          requestHash: HASH_A,
          operationContext: { payload: "x".repeat(5000) },
          expiresAt: new Date(Date.now() + 60_000)
        })
      )
    ).rejects.toMatchObject({
      cause: { constraint_name: "idempotency_keys_operation_context_shape_check" }
    });
  });
});

describe("#10 补偿钩子 compensateExternalEffect（final 失败拆外部副作用）", () => {
  // 共用 opts：钩子产出 { sha }，补偿器由用例注入；业务回调按需抛 final/retryable。
  function makeHookOpts(
    key: string,
    chapterId: string,
    compensate: CompensateEffectFn<{ sha: string }>
  ): IdempotentUowOptions<ChapterRecord, { sha: string }> {
    return {
      operationType: "chapter.create",
      idempotencyKey: key,
      requestHash: HASH_A,
      successStatus: 201,
      resourceType: "chapter",
      resourceIdOf: () => chapterId,
      toSnapshot: (c) => ({ id: c.id }),
      externalEffect: () => Promise.resolve({ sha: "side-effect-sha" }),
      compensateExternalEffect: compensate
    };
  }

  // DomainError 默认 final（模拟 createProject 的 title_conflict：钩子已建仓、tx2 业务终态拒绝）。
  const finalFn: IdempotentUowFn<ChapterRecord, { sha: string }> = () =>
    Promise.reject(new DomainError("chapter.number_conflict", { params: { chapter_number: 1 } }));

  it("业务 final 失败 + 钩子已执行 → 补偿调用一次（收到钩子产出 effect + ctx），原始错误仍抛出", async () => {
    const ctx = await seedTenant();
    const projectId = await seedProject(ctx);
    const key = `chapter.create:${createUuidV7()}`;
    const compensate = vi.fn<(effect: { sha: string }, ctx: TenantContext) => Promise<void>>(() =>
      Promise.resolve()
    );
    const opts = makeHookOpts(key, createUuidV7(), compensate);

    await expect(withIdempotentUnitOfWork(ctx, opts, finalFn)).rejects.toBeInstanceOf(DomainError);
    expect(compensate).toHaveBeenCalledOnce();
    expect(compensate).toHaveBeenCalledWith({ sha: "side-effect-sha" }, ctx); // 拿到钩子产出 + ctx
    expect(await countChapters(ctx, projectId)).toBe(0); // tx2 回滚，无业务行
  });

  it("业务 retryable 失败 + 钩子已执行 → 不补偿（留副作用给同 key 重试 reclaim 复用）", async () => {
    const ctx = await seedTenant();
    const projectId = await seedProject(ctx);
    const key = `chapter.create:${createUuidV7()}`;
    const compensate = vi.fn<(effect: { sha: string }, ctx: TenantContext) => Promise<void>>(() =>
      Promise.resolve()
    );
    const opts = makeHookOpts(key, createUuidV7(), compensate);
    const retryableFn: IdempotentUowFn<ChapterRecord, { sha: string }> = () =>
      Promise.reject(new Error("pg blip")); // generic → system.unknown → retryable

    await expect(withIdempotentUnitOfWork(ctx, opts, retryableFn)).rejects.toThrow("pg blip");
    expect(compensate).not.toHaveBeenCalled();
    expect(await countChapters(ctx, projectId)).toBe(0);
  });

  it("钩子自身失败（effectRan=false）→ 不补偿（无副作用可拆 / 留给 reclaim）", async () => {
    const ctx = await seedTenant();
    const projectId = await seedProject(ctx);
    const key = `chapter.create:${createUuidV7()}`;
    const chapterId = createUuidV7();
    const compensate = vi.fn<(effect: { sha: string }, ctx: TenantContext) => Promise<void>>(() =>
      Promise.resolve()
    );
    const opts: IdempotentUowOptions<ChapterRecord, { sha: string }> = {
      ...makeHookOpts(key, chapterId, compensate),
      externalEffect: () => Promise.reject(new Error("gitea down")) // 钩子未产出 → effectRan=false
    };
    const fn = vi.fn(chapterFn(ctx, projectId, chapterId, 1, "不该执行"));

    await expect(withIdempotentUnitOfWork(ctx, opts, fn)).rejects.toThrow("gitea down");
    expect(fn).not.toHaveBeenCalled();
    expect(compensate).not.toHaveBeenCalled();
  });

  it("final 失败但未提供补偿器（opt-in，如 publish/revert）→ 正常抛原始错误，不因缺补偿器报错", async () => {
    const ctx = await seedTenant();
    const projectId = await seedProject(ctx);
    const key = `chapter.create:${createUuidV7()}`;
    const opts: IdempotentUowOptions<ChapterRecord, { sha: string }> = {
      operationType: "chapter.create",
      idempotencyKey: key,
      requestHash: HASH_A,
      successStatus: 201,
      resourceType: "chapter",
      resourceIdOf: () => createUuidV7(),
      toSnapshot: (c) => ({ id: c.id }),
      externalEffect: () => Promise.resolve({ sha: "no-compensator" })
      // 故意不提供 compensateExternalEffect（opt-in）
    };

    await expect(withIdempotentUnitOfWork(ctx, opts, finalFn)).rejects.toBeInstanceOf(DomainError);
    expect(await countChapters(ctx, projectId)).toBe(0);
  });

  it("补偿器自身抛错 → 经 onBackgroundError 上报，且不覆盖原始业务错误", async () => {
    const ctx = await seedTenant();
    const projectId = await seedProject(ctx);
    const key = `chapter.create:${createUuidV7()}`;
    const onBackgroundError = vi.fn();
    const uow = createIdempotentUnitOfWork({
      withTenantTransaction,
      onBackgroundError
    }).withIdempotentUnitOfWork;
    const compErr = new Error("deleteRepo 5xx");
    const compensate = vi.fn<(effect: { sha: string }, ctx: TenantContext) => Promise<void>>(() =>
      Promise.reject(compErr)
    );
    const opts = makeHookOpts(key, createUuidV7(), compensate);

    // rethrow 的必须是**原始**业务错误（按 code 钉死），不是补偿器的错——否则补偿失败会把 409 掩盖成别的。
    const thrown = await uow(ctx, opts, finalFn).catch((e: unknown) => e);
    expect(thrown).toBeInstanceOf(DomainError);
    if (thrown instanceof DomainError) {
      expect(thrown.code).toBe("chapter.number_conflict");
    }
    expect(compensate).toHaveBeenCalledOnce();
    expect(onBackgroundError).toHaveBeenCalledWith("idempotency.compensateExternalEffect", compErr);
    expect(await countChapters(ctx, projectId)).toBe(0);
  });
});

describe("#8 toSnapshot 抛错 → failed_final（而非 failed_retryable）+ onBackgroundError 上报", () => {
  it("toSnapshot 抛错 → tx2 回滚（无业务行）+ onBackgroundError('idempotency.toSnapshot') 上报 + 抛 SnapshotSerializationError", async () => {
    const ctx = await seedTenant();
    const projectId = await seedProject(ctx);
    const key = `chapter.create:${createUuidV7()}`;
    const chapterId = createUuidV7();
    const onBackgroundError = vi.fn();
    const uow = createIdempotentUnitOfWork({
      withTenantTransaction,
      onBackgroundError
    }).withIdempotentUnitOfWork;
    const snapErr = new Error("mapper 意外 null 字段");
    const opts: IdempotentUowOptions<ChapterRecord> = {
      operationType: "chapter.create",
      idempotencyKey: key,
      requestHash: HASH_A,
      successStatus: 201,
      resourceType: "chapter",
      resourceIdOf: () => chapterId,
      // 违反纯函数契约：确定性抛错（模拟 A.08 真实 wire mapper 撞上意外 null / 不可序列化字段）。
      toSnapshot: () => {
        throw snapErr;
      }
    };

    const thrown = await uow(ctx, opts, chapterFn(ctx, projectId, chapterId, 1, "会被回滚")).catch(
      (e: unknown) => e
    );
    // 抛的是 SnapshotSerializationError（非裸 Error），原始 mapper 错挂在 cause 上供排查。
    expect(thrown).toBeInstanceOf(SnapshotSerializationError);
    expect((thrown as SnapshotSerializationError).cause).toBe(snapErr);
    // 响亮上报（不埋雷）：context 固定为 "idempotency.toSnapshot"，带原始错误。
    expect(onBackgroundError).toHaveBeenCalledWith("idempotency.toSnapshot", snapErr);
    // tx2 回滚：业务行 + 事件都不落库（拿不到有效快照就不留半成品成功行）。
    expect(await countChapters(ctx, projectId)).toBe(0);
  });

  it("归 failed_final：同 key 同 hash 重试 → replay_failure（不重跑业务）+ status 500 + system.unknown", async () => {
    const ctx = await seedTenant();
    const projectId = await seedProject(ctx);
    const key = `chapter.create:${createUuidV7()}`;
    const chapterId = createUuidV7();
    let throwOnSnapshot = true;
    const opts: IdempotentUowOptions<ChapterRecord> = {
      operationType: "chapter.create",
      idempotencyKey: key,
      requestHash: HASH_A,
      successStatus: 201,
      resourceType: "chapter",
      resourceIdOf: () => chapterId,
      toSnapshot: (c) => {
        if (throwOnSnapshot) throw new Error("确定性 mapper bug");
        return { id: c.id };
      }
    };

    // 第一次：toSnapshot 抛错 → 落 failed_final（走 module 级 uow，无 onBackgroundError 也不影响分类）。
    await expect(
      withIdempotentUnitOfWork(ctx, opts, chapterFn(ctx, projectId, chapterId, 1, "首次"))
    ).rejects.toBeInstanceOf(SnapshotSerializationError);
    expect(await countChapters(ctx, projectId)).toBe(0);

    // 第二次同 key 同 hash：final → begin 命中 replay_failure，业务回调 fn 根本不跑，返回首次失败的 status/body。
    // 对照（若错判 retryable）：会 reclaim→started→重跑 fn→即便快照这次不抛也会新建业务行，count 变 1——本用例即钉死不发生。
    throwOnSnapshot = false; // 即便快照这次能成功，final 也不该给它重跑机会
    const fn = vi.fn(chapterFn(ctx, projectId, chapterId, 1, "不该重跑"));
    const out = await withIdempotentUnitOfWork(ctx, opts, fn);
    expect(out.replayed).toBe(true);
    if (out.replayed) {
      expect(out.responseStatus).toBe(500);
      expect(out.responseBody).toEqual({ error_code: "system.unknown", params: {} });
    }
    expect(fn).not.toHaveBeenCalled(); // final：业务不重跑
    expect(await countChapters(ctx, projectId)).toBe(0); // 仍无业务行
  });
});

describe("#73 resourceIdOf 从 tx2 实际结果投影资源 ID", () => {
  it("投影抛错 → tx2 回滚、响亮上报并冻结 final 500，重放不再执行业务", async () => {
    const ctx = await seedTenant();
    const projectId = await seedProject(ctx);
    const key = `chapter.create:${createUuidV7()}`;
    const chapterId = createUuidV7();
    const projectionErr = new Error("实际结果缺少主资源 ID");
    const onBackgroundError = vi.fn();
    const guardedUow = createIdempotentUnitOfWork({
      withTenantTransaction,
      onBackgroundError
    }).withIdempotentUnitOfWork;
    let projectionBroken = true;
    const opts: IdempotentUowOptions<ChapterRecord> = {
      operationType: "chapter.create",
      idempotencyKey: key,
      requestHash: HASH_A,
      successStatus: 201,
      resourceType: "chapter",
      resourceIdOf: (chapter) => {
        if (projectionBroken) throw projectionErr;
        return chapter.id;
      },
      toSnapshot: (chapter) => ({ id: chapter.id })
    };

    const thrown = await guardedUow(ctx, opts, chapterFn(ctx, projectId, chapterId, 1, "会被回滚")).catch(
      (err: unknown) => err
    );
    expect(thrown).toBeInstanceOf(IdempotencyResultProjectionError);
    expect((thrown as IdempotencyResultProjectionError).projection).toBe("resourceIdOf");
    expect((thrown as IdempotencyResultProjectionError).cause).toBe(projectionErr);
    expect(onBackgroundError).toHaveBeenCalledWith("idempotency.resourceIdOf", projectionErr);
    expect(await countChapters(ctx, projectId)).toBe(0);

    projectionBroken = false;
    const business = vi.fn(chapterFn(ctx, projectId, chapterId, 1, "不应重跑"));
    const replay = await guardedUow(ctx, opts, business);
    expect(replay).toEqual({
      replayed: true,
      responseStatus: 500,
      responseBody: { error_code: "system.unknown", params: {} }
    });
    expect(business).not.toHaveBeenCalled();
    expect(await countChapters(ctx, projectId)).toBe(0);
  });
});
