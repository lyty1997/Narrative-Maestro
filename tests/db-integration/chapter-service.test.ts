/**
 * A.08 ChapterService 真 PG 集成矩阵：create(UoW)/get/list 的契约行为 + publish 顺延校验。
 * 需 docker PG + db:migrate + db:roles；用 `pnpm test:db` 跑。每个用例造全新 tenant/project 自隔离。
 *
 * 覆盖：① createChapter 首次落库 + 同 key 同 hash 重放 ② 父项目不存在 / 跨租户 → project.not_found
 *      ③ 章节号唯一冲突 → DomainError(final) + 重放原 409 ④ getChapter 跨租户 / 不存在 → chapter.not_found
 *      ⑤ listChapters 按章号升序 + 跨租户项目 not_found ⑥ publish 顺延 A.11 即 reject。
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import {
  buildSystemDb,
  buildTenantDb,
  createChapterService,
  createDbClient,
  createIdempotentUnitOfWork,
  createPgTransactions,
  DomainError,
  loadDbPoolConfigFromEnv
} from "@narrative-maestro/core";
import type {
  ChapterService,
  CommandContext,
  CreateChapterCommand,
  DbClient,
  ProjectId,
  ProjectInsert,
  RequestContext,
  TenantContext,
  WithSystemTransaction,
  WithTenantTransaction
} from "@narrative-maestro/core";
import type { OperationType } from "@narrative-maestro/shared";
import { createUuidV7 } from "@narrative-maestro/shared";

let client: DbClient;
let withTenantTransaction: WithTenantTransaction;
let withSystemTransaction: WithSystemTransaction;
let service: ChapterService;

beforeAll(async () => {
  client = await createDbClient(loadDbPoolConfigFromEnv(process.env));
  const tx = createPgTransactions({ client, buildTenantDb, buildSystemDb });
  withTenantTransaction = tx.withTenantTransaction;
  withSystemTransaction = tx.withSystemTransaction;
  const { withIdempotentUnitOfWork } = createIdempotentUnitOfWork({
    withTenantTransaction: tx.withTenantTransaction
  });
  service = createChapterService({
    withTenantTransaction: tx.withTenantTransaction,
    withIdempotentUnitOfWork,
    toChapterSnapshot: (c): unknown => ({ id: c.id, chapter_number: c.chapterNumber, title: c.title })
  });
});

afterAll(async () => {
  await client.close();
});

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

// 章节需先有 project（chapters.project_id FK）；直接经 repo 落项目（本测试聚焦 ChapterService）。
async function seedProject(ctx: TenantContext): Promise<ProjectId> {
  const id = createUuidV7();
  const insert: ProjectInsert = {
    id,
    tenantId: ctx.tenantId,
    title: `p-${id.slice(0, 8)}`,
    templateId: "xuanhuan",
    guidanceLevel: "balanced",
    autoAdvance: false,
    monthlyCostLimitMicrounits: 30_000_000,
    gitRepoPath: `repos/${id}`
  };
  await withTenantTransaction(ctx, (db) => db.projects.insertProject(insert));
  return id;
}

function mkReq(): RequestContext {
  return { requestId: createUuidV7(), traceId: createUuidV7(), startedAt: new Date() };
}
function mkCmd(projectId: ProjectId, chapterNumber: number, title: string): CreateChapterCommand {
  return { projectId, chapterNumber, title };
}
function mkOpts(operationType: OperationType): CommandContext {
  return { operationType, idempotencyKey: `${operationType}:${createUuidV7()}` };
}

describe("A.08 ChapterService 真 PG", () => {
  it("createChapter 首次落库 + 同 key 同 hash 重放命中", async () => {
    const ctx = await seedTenant();
    const projectId = await seedProject(ctx);
    const opts = mkOpts("chapter.create");

    const out1 = await service.createChapter(ctx, mkReq(), mkCmd(projectId, 1, "第一章"), opts);
    if (out1.replayed) throw new Error("期望首次执行（replayed=false）");
    expect(out1.result.chapterNumber).toBe(1);
    expect(out1.result.projectId).toBe(projectId);
    expect(out1.result.status).toBe("BACKLOG");

    const out2 = await service.createChapter(ctx, mkReq(), mkCmd(projectId, 1, "第一章"), opts);
    expect(out2.replayed).toBe(true);
    if (out2.replayed) {
      expect(out2.responseStatus).toBe(201);
      expect(out2.responseBody).toEqual({ id: out1.result.id, chapter_number: 1, title: "第一章" });
    }
    const page = await service.listChapters(ctx, projectId, { limit: 50 });
    expect(page.items.length).toBe(1);
  });

  it("createChapter：父项目不存在 / 跨租户 → project.not_found（不落库）", async () => {
    const ctxA = await seedTenant();
    const ctxB = await seedTenant();
    const projectA = await seedProject(ctxA);
    // B 拿 A 的 projectId 建章 → RLS 返 null → project.not_found
    await expect(
      service.createChapter(ctxB, mkReq(), mkCmd(projectA, 1, "x"), mkOpts("chapter.create"))
    ).rejects.toBeInstanceOf(DomainError);
    // 随机不存在 projectId
    await expect(
      service.createChapter(ctxA, mkReq(), mkCmd(createUuidV7(), 1, "x"), mkOpts("chapter.create"))
    ).rejects.toBeInstanceOf(DomainError);
  });

  it("章节号唯一冲突 → DomainError(final) 不落库；同 key 重放原 409", async () => {
    const ctx = await seedTenant();
    const projectId = await seedProject(ctx);
    await service.createChapter(ctx, mkReq(), mkCmd(projectId, 1, "第一章"), mkOpts("chapter.create"));

    const optsDup = mkOpts("chapter.create");
    await expect(
      service.createChapter(ctx, mkReq(), mkCmd(projectId, 1, "重复章号"), optsDup)
    ).rejects.toBeInstanceOf(DomainError);
    const page = await service.listChapters(ctx, projectId, { limit: 50 });
    expect(page.items.length).toBe(1);

    const replay = await service.createChapter(ctx, mkReq(), mkCmd(projectId, 1, "重复章号"), optsDup);
    expect(replay.replayed).toBe(true);
    if (replay.replayed) {
      expect(replay.responseStatus).toBe(409);
      expect(replay.responseBody).toEqual({
        error_code: "chapter.number_conflict",
        params: { chapter_number: 1 }
      });
    }
  });

  it("getChapter：不存在 / 跨租户 → chapter.not_found", async () => {
    const ctxA = await seedTenant();
    const ctxB = await seedTenant();
    const projectId = await seedProject(ctxA);
    const out = await service.createChapter(
      ctxA,
      mkReq(),
      mkCmd(projectId, 1, "第一章"),
      mkOpts("chapter.create")
    );
    if (out.replayed) throw new Error("应首次执行");

    await expect(service.getChapter(ctxA, out.result.id)).resolves.toMatchObject({ id: out.result.id });
    await expect(service.getChapter(ctxB, out.result.id)).rejects.toBeInstanceOf(DomainError);
    await expect(service.getChapter(ctxA, createUuidV7())).rejects.toBeInstanceOf(DomainError);
  });

  it("listChapters 按章号升序；跨租户项目 → project.not_found", async () => {
    const ctxA = await seedTenant();
    const ctxB = await seedTenant();
    const projectId = await seedProject(ctxA);
    await service.createChapter(ctxA, mkReq(), mkCmd(projectId, 2, "第二章"), mkOpts("chapter.create"));
    await service.createChapter(ctxA, mkReq(), mkCmd(projectId, 1, "第一章"), mkOpts("chapter.create"));

    const page = await service.listChapters(ctxA, projectId, { limit: 50 });
    expect(page.items.map((c) => c.chapterNumber)).toEqual([1, 2]);
    // B 列 A 的项目 → project.not_found（而非空列表）
    await expect(service.listChapters(ctxB, projectId, { limit: 50 })).rejects.toBeInstanceOf(DomainError);
  });

  it("publish 顺延 A.11：调用即 reject", async () => {
    const ctx = await seedTenant();
    const projectId = await seedProject(ctx);
    const out = await service.createChapter(
      ctx,
      mkReq(),
      mkCmd(projectId, 1, "第一章"),
      mkOpts("chapter.create")
    );
    if (out.replayed) throw new Error("应首次执行");

    await expect(
      service.publish(
        ctx,
        mkReq(),
        {
          chapterId: out.result.id,
          chapterRevision: 1,
          draftRevision: 1,
          baseGitRef: null,
          commitMessage: "x",
          submitForReview: false
        },
        mkOpts("chapter.publish")
      )
    ).rejects.toThrow(/A\.11/);
  });
});
