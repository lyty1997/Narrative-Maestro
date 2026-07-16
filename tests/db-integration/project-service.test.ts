/**
 * A.08 ProjectService 真 PG 集成矩阵：在真库上验证 create(UoW)/list/get/patch/delete 的契约行为。
 * 需 docker PG + db:migrate + db:roles；用 `pnpm test:db` 跑。每个用例造全新 tenant 自隔离。
 *
 * 覆盖：① createProject 首次落库 + 同 key 同 hash 重放（不重复执行、createRepo 不再调）
 *      ② title 唯一冲突 → DomainError(final) 不落库 + 重放原 409 错误体
 *      ③ getProject 跨租户 / 不存在 → project.not_found ④ patchProject 改名 + 软删后 not_found
 *      ⑤ deleteProject 软删幂等（再删 not_found）⑥ listProjects 分页。
 */
import { Buffer } from "node:buffer";

import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import {
  buildSystemDb,
  buildTenantDb,
  createDbClient,
  createIdempotentUnitOfWork,
  createPgTransactions,
  createProjectService,
  DomainError,
  loadDbPoolConfigFromEnv
} from "@narrative-maestro/core";
import type {
  CommandContext,
  CreateProjectCommand,
  CreateRepoInput,
  DbClient,
  DeleteRepoInput,
  GitRepoProvisioner,
  ProjectRecord,
  ProjectService,
  RequestContext,
  TenantContext,
  WithSystemTransaction,
  WithTenantTransaction
} from "@narrative-maestro/core";
import type { OperationType } from "@narrative-maestro/shared";
import { createUuidV7 } from "@narrative-maestro/shared";

let client: DbClient;
let withSystemTransaction: WithSystemTransaction;
let withTenantTransaction: WithTenantTransaction;
let service: ProjectService;

// fake 建仓端口（真实 Gitea = A.11）：记录调用次数，验证 replay 时 fn 不再跑故不再建仓。
// 显式声明入参签名（而非默认无参 vi.fn）→ `.mock.calls[i][0]` 有类型，可断言「补偿删的正是冲突那次建的 path」。
const createRepo = vi.fn<(input: CreateRepoInput) => Promise<void>>(() => Promise.resolve());
// deleteRepo（#10 孤儿仓补偿）：UoW 在 createProject 的 final 失败时 best-effort 调用拆孤儿仓。fake 默认成功（幂等删）。
const deleteRepo = vi.fn<(input: DeleteRepoInput) => Promise<void>>(() => Promise.resolve());
const provisioner: GitRepoProvisioner = { createRepo, deleteRepo };

// 注入的快照序列化器（A.08 路由会注入真实 domain→wire mapper）：产出 JSON-safe 资源快照。
const toProjectSnapshot = (p: ProjectRecord): unknown => ({ id: p.id, title: p.title, status: p.status });

beforeAll(async () => {
  client = await createDbClient(loadDbPoolConfigFromEnv(process.env));
  const tx = createPgTransactions({ client, buildTenantDb, buildSystemDb });
  withSystemTransaction = tx.withSystemTransaction;
  withTenantTransaction = tx.withTenantTransaction;
  const { withIdempotentUnitOfWork } = createIdempotentUnitOfWork({
    withTenantTransaction: tx.withTenantTransaction
  });
  service = createProjectService({
    withTenantTransaction: tx.withTenantTransaction,
    withIdempotentUnitOfWork,
    gitRepoProvisioner: provisioner,
    toProjectSnapshot
  });
});

beforeEach(() => {
  createRepo.mockClear();
  deleteRepo.mockClear();
  createRepo.mockReturnValue(Promise.resolve()); // 清掉上个用例可能设的 mockRejectedValueOnce 残留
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

function mkReq(): RequestContext {
  return { requestId: createUuidV7(), traceId: createUuidV7(), startedAt: new Date() };
}
function mkCmd(title: string): CreateProjectCommand {
  return { title, templateId: "xuanhuan", guidanceLevel: "balanced", autoAdvance: false };
}
// 每次新 key（同一次写操作的 retry 才复用）；operationType 即幂等作用域。
function mkOpts(operationType: OperationType): CommandContext {
  return { operationType, idempotencyKey: `${operationType}:${createUuidV7()}` };
}

describe("A.08 ProjectService 真 PG", () => {
  it("createProject 首次落库 + 同 key 同 hash 重放命中（业务只发生一次，createRepo 不再调）", async () => {
    const ctx = await seedTenant();
    const opts = mkOpts("project.create");

    const out1 = await service.createProject(ctx, mkReq(), mkCmd("我的书"), opts);
    if (out1.replayed) throw new Error("期望首次执行（replayed=false）");
    expect(out1.result.tenantId).toBe(ctx.tenantId);
    expect(out1.result.status).toBe("INSPIRATION");
    expect(out1.result.gitRepoPath).toBe(`repos/${out1.result.id}`);
    expect(createRepo).toHaveBeenCalledOnce();

    const defaultVolume = await withTenantTransaction(ctx, (db) =>
      db.volumes.findDefaultByProject(out1.result.id)
    );
    expect(defaultVolume).toMatchObject({
      tenantId: ctx.tenantId,
      projectId: out1.result.id,
      volumeNumber: 1,
      title: "第一卷",
      chapterRange: "[1,100001)",
      deletedAt: null
    });
    if (defaultVolume === null) throw new Error("创建项目必须同事务创建真实默认卷");

    // 重放：同 opts（同 key）+ 同 command（同 hash）→ 命中首次快照，fn 不再跑。
    const out2 = await service.createProject(ctx, mkReq(), mkCmd("我的书"), opts);
    expect(out2.replayed).toBe(true);
    if (out2.replayed) {
      expect(out2.responseStatus).toBe(201);
      expect(out2.responseBody).toEqual({ id: out1.result.id, title: "我的书", status: "INSPIRATION" });
    }
    expect(createRepo).toHaveBeenCalledOnce(); // 仍只 1 次
    const page = await service.listProjects(ctx, { limit: 50 });
    expect(page.items.length).toBe(1);

    // replay 不得重复造默认卷或重复 append 事件；两条创建事件分属 project / volume 流。
    const projectEvents = await withTenantTransaction(ctx, (db) =>
      db.eventStore.list({ entityRef: { kind: "project", id: out1.result.id }, limit: 10 })
    );
    expect(projectEvents).toHaveLength(1);
    expect(projectEvents[0]).toMatchObject({
      kind: "project.created",
      kindVersion: 2,
      payload: {
        project_id: out1.result.id,
        title: "我的书",
        template_id: "xuanhuan",
        git_repo_path: `repos/${out1.result.id}`,
        default_volume_id: defaultVolume.id
      }
    });
    const volumeEvents = await withTenantTransaction(ctx, (db) =>
      db.eventStore.list({ entityRef: { kind: "volume", id: defaultVolume.id }, limit: 10 })
    );
    expect(volumeEvents).toHaveLength(1);
    expect(volumeEvents[0]).toMatchObject({
      kind: "volume.created",
      kindVersion: 1,
      payload: {
        volume_id: defaultVolume.id,
        volume_number: 1,
        title: "第一卷",
        chapter_range: "[1,100001)",
        is_default: true
      }
    });
  });

  // A.11-P1（#20）：建仓已从 tx2 回调内上移到 tx1/tx2 之间的外部副作用钩子。验证「钩子失败 → 业务行不落库
  // （钩子在 tx2 之前）+ generic error → failed_retryable → 同 key 重试重新建仓并落库」，与迁移前等价。
  it("建仓失败（钩子抛错）→ 项目不落库；同 key 重试重新建仓并落库", async () => {
    const ctx = await seedTenant();
    const opts = mkOpts("project.create");
    createRepo.mockRejectedValueOnce(new Error("gitea down")); // 仅首次抛错，重试回落基础实现（resolve）

    await expect(service.createProject(ctx, mkReq(), mkCmd("建仓失败"), opts)).rejects.toThrow("gitea down");
    // 钩子在 tx2 之前抛错 → 没有任何 PG 业务行落库
    expect((await service.listProjects(ctx, { limit: 50 })).items.length).toBe(0);
    expect(createRepo).toHaveBeenCalledOnce();

    // 同 key + 同 command（同 request_hash）重试：generic error → failed_retryable → reclaim → started → 重新建仓 + 落库。
    const out = await service.createProject(ctx, mkReq(), mkCmd("建仓失败"), opts);
    expect(out.replayed).toBe(false);
    expect(createRepo).toHaveBeenCalledTimes(2);
    expect((await service.listProjects(ctx, { limit: 50 })).items.length).toBe(1);
    // #10：第一次钩子自身失败（effectRan=false）→ 无副作用可拆；该次失败又是 retryable → 两重原因都不补偿 → 全程不删仓。
    expect(deleteRepo).not.toHaveBeenCalled();
  });

  it("title 唯一冲突 → DomainError(final) 不落库；同 key 重放原 409 错误体", async () => {
    const ctx = await seedTenant();
    await service.createProject(ctx, mkReq(), mkCmd("重名"), mkOpts("project.create"));

    const optsDup = mkOpts("project.create"); // 不同 key、同标题
    await expect(service.createProject(ctx, mkReq(), mkCmd("重名"), optsDup)).rejects.toBeInstanceOf(
      DomainError
    );
    const page = await service.listProjects(ctx, { limit: 50 });
    expect(page.items.length).toBe(1); // 冲突未落第二行

    // #10：第二次（冲突那次）钩子已建仓、tx2 title_conflict 是 final → UoW best-effort 补偿删孤儿仓恰一次，
    // 且删的正是第二次建的那个仓（createRepo 第 2 次调用的 path）；第一次成功的仓不删。
    expect(createRepo).toHaveBeenCalledTimes(2);
    expect(deleteRepo).toHaveBeenCalledOnce();
    expect(deleteRepo.mock.calls[0]?.[0]).toEqual(createRepo.mock.calls[1]?.[0]);

    const replay = await service.createProject(ctx, mkReq(), mkCmd("重名"), optsDup);
    expect(replay.replayed).toBe(true);
    if (replay.replayed) {
      expect(replay.responseStatus).toBe(409);
      expect(replay.responseBody).toEqual({
        error_code: "project.title_conflict",
        params: { title: "重名" }
      });
    }
  });

  it("getProject：不存在 / 跨租户 → project.not_found", async () => {
    const ctxA = await seedTenant();
    const ctxB = await seedTenant();
    const out = await service.createProject(ctxA, mkReq(), mkCmd("A 的书"), mkOpts("project.create"));
    if (out.replayed) throw new Error("应首次执行");

    await expect(service.getProject(ctxA, out.result.id)).resolves.toMatchObject({ id: out.result.id });
    // 跨租户用裸 ID 读 → RLS 返 null → not_found
    await expect(service.getProject(ctxB, out.result.id)).rejects.toBeInstanceOf(DomainError);
    // 随机不存在 ID
    await expect(service.getProject(ctxA, createUuidV7())).rejects.toBeInstanceOf(DomainError);
  });

  it("patchProject 改名生效；不存在 → not_found", async () => {
    const ctx = await seedTenant();
    const out = await service.createProject(ctx, mkReq(), mkCmd("旧名"), mkOpts("project.create"));
    if (out.replayed) throw new Error("应首次执行");

    const patched = await service.patchProject(ctx, mkReq(), out.result.id, { title: "新名" });
    expect(patched.title).toBe("新名");
    await expect(service.patchProject(ctx, mkReq(), createUuidV7(), { title: "x" })).rejects.toBeInstanceOf(
      DomainError
    );
  });

  it("patchProject 空 command 短路（#15）：不 append metadata_updated / 不 bump updated_at / 回当前资源；不存在仍 not_found", async () => {
    const ctx = await seedTenant();
    const out = await service.createProject(ctx, mkReq(), mkCmd("原名"), mkOpts("project.create"));
    if (out.replayed) throw new Error("应首次执行");
    const before = out.result;

    // 空 command（全 undefined）→ no-op 短路：回当前资源、title 不变、updated_at 未 bump。
    const patched = await service.patchProject(ctx, mkReq(), before.id, {});
    expect(patched.id).toBe(before.id);
    expect(patched.title).toBe("原名");
    expect(patched.updatedAt.getTime()).toBe(before.updatedAt.getTime());

    // 事件流只有 project.created —— 未 append 空 payload 的 project.metadata_updated（不污染事件流）。
    const events = await withTenantTransaction(ctx, (db) =>
      db.eventStore.list({ entityRef: { kind: "project", id: before.id }, limit: 50 })
    );
    expect(events.map((e) => e.kind)).toEqual(["project.created"]);

    // 空 command patch 不存在的项目 → 短路路径也强制存在性 → not_found（findProjectById 返 null 分支）。
    await expect(service.patchProject(ctx, mkReq(), createUuidV7(), {})).rejects.toBeInstanceOf(DomainError);

    // 空 command patch 已软删的项目 → 仍 not_found（findProjectById 不滤 deleted_at → 返回软删行，
    // 靠短路守卫 current.deletedAt !== null 拦下；驱动的是与「不存在」不同的另一分支，锁死契约 §8.5「软删→not_found」）。
    const del = await service.createProject(ctx, mkReq(), mkCmd("待删空patch"), mkOpts("project.create"));
    if (del.replayed) throw new Error("应首次执行");
    await service.deleteProject(ctx, mkReq(), del.result.id);
    await expect(service.patchProject(ctx, mkReq(), del.result.id, {})).rejects.toBeInstanceOf(DomainError);
  });

  it("deleteProject 软删后 getProject not_found；再删 not_found（幂等）", async () => {
    const ctx = await seedTenant();
    const out = await service.createProject(ctx, mkReq(), mkCmd("待删"), mkOpts("project.create"));
    if (out.replayed) throw new Error("应首次执行");

    await service.deleteProject(ctx, mkReq(), out.result.id);
    await expect(service.getProject(ctx, out.result.id)).rejects.toBeInstanceOf(DomainError);
    const page = await service.listProjects(ctx, { limit: 50 });
    expect(page.items.length).toBe(0); // 软删项目不在列表
    await expect(service.deleteProject(ctx, mkReq(), out.result.id)).rejects.toBeInstanceOf(DomainError);
  });

  it("listProjects 分页：limit=1 给 nextCursor，续页取下一条", async () => {
    const ctx = await seedTenant();
    await service.createProject(ctx, mkReq(), mkCmd("书一"), mkOpts("project.create"));
    await service.createProject(ctx, mkReq(), mkCmd("书二"), mkOpts("project.create"));

    const p1 = await service.listProjects(ctx, { limit: 1 });
    expect(p1.items.length).toBe(1);
    const cursor = p1.nextCursor;
    if (cursor === null) throw new Error("期望 limit=1 时有 nextCursor");
    const p2 = await service.listProjects(ctx, { limit: 1, cursor });
    expect(p2.items.length).toBe(1);
    expect(p2.items[0]?.id).not.toBe(p1.items[0]?.id);
  });

  it("listProjects：畸形游标（字符集合法但内容非 JSON）→ request.invalid_cursor 而非 500（#27）", async () => {
    const ctx = await seedTenant();
    // base64url 字符集合法（过 route 层字符集闸），但解码后是非 JSON 文本 → decodeCursor 的 JSON.parse 抛
    // SyntaxError → decodeAndParseCursor 翻成 DomainError('request.invalid_cursor')（不再冒泡成 system.unknown/500）。
    const badCursor = Buffer.from("not-json{", "utf8").toString("base64url");
    await expect(service.listProjects(ctx, { limit: 10, cursor: badCursor })).rejects.toMatchObject({
      code: "request.invalid_cursor",
      httpStatus: 400
    });
    await expect(service.listProjects(ctx, { limit: 10, cursor: badCursor })).rejects.toBeInstanceOf(
      DomainError
    );
  });

  it("listProjects：跨列表游标（chapter-version 形状 {c,g} 回传 projects）→ request.invalid_cursor（#27）", async () => {
    const ctx = await seedTenant();
    // 合法 base64url + 合法 JSON，但字段形状是 chapter-version 游标 {c,g}，projects 期望 {u,i} → ProjectCursorSchema
    // 校验失败（ZodError）→ invalid_cursor（非 500）。模拟前端把 A 列表游标误回传 B 列表接口。
    const crossCursor = Buffer.from(
      JSON.stringify({ c: "2026-06-14T00:00:00.000Z", g: "deadbeef" }),
      "utf8"
    ).toString("base64url");
    await expect(service.listProjects(ctx, { limit: 10, cursor: crossCursor })).rejects.toMatchObject({
      code: "request.invalid_cursor",
      httpStatus: 400
    });
  });

  it("listProjects：值级非法游标（含 PG 不接受的 year 0000）→ request.invalid_cursor（#27/#68 复核）", async () => {
    const ctx = await seedTenant();
    // 结构合法 {u,i} 且字段都是 string（过 ProjectCursorSchema 的旧 z.string()），但 u 非 ISO 时间戳、i 非 UUID。
    // 收紧为 z.iso.datetime()/z.guid() 后 → ZodError → invalid_cursor(400)，而非到 ${u}::timestamptz / ${i}::uuid
    // 强转才在 PG 报错冒泡成 system.unknown/500。
    const valueInvalid = Buffer.from(JSON.stringify({ u: "not-a-date", i: "not-a-uuid" }), "utf8").toString(
      "base64url"
    );
    await expect(service.listProjects(ctx, { limit: 10, cursor: valueInvalid })).rejects.toMatchObject({
      code: "request.invalid_cursor",
      httpStatus: 400
    });

    // z.iso.datetime() 会接受 year 0000，但 PG timestamptz 参数强转会抛 22008；必须在 schema 边界拒绝。
    const pgInvalid = Buffer.from(
      JSON.stringify({ u: "0000-01-01T00:00:00.000Z", i: ctx.tenantId }),
      "utf8"
    ).toString("base64url");
    await expect(service.listProjects(ctx, { limit: 10, cursor: pgInvalid })).rejects.toMatchObject({
      code: "request.invalid_cursor",
      httpStatus: 400
    });
  });

  it("listProjects 分页：同毫秒 updated_at 多项目跨页不漏（date_trunc 毫秒对齐，#27）", async () => {
    const ctx = await seedTenant();
    const ids: string[] = [];
    for (const title of ["书甲", "书乙", "书丙"]) {
      const out = await service.createProject(ctx, mkReq(), mkCmd(title), mkOpts("project.create"));
      if (out.replayed) throw new Error("应首次执行");
      ids.push(out.result.id);
    }
    // 裸 SQL 强制三项目 updated_at 落同一毫秒(.123)、仅微秒不同(.123001/.123002/.123003)。projects 非 append-only 可 UPDATE。
    // 不截断毫秒时：ORDER BY updated_at DESC 由微秒定序，但游标只有毫秒精度(.123000)——同毫秒而微秒更大的行会被
    // keyset 整组判「不小于游标」漏翻，limit=1 翻页只能取到 1/3。date_trunc 到毫秒后由 id 次级键定序，三页全覆盖。
    const rows = ids.map((id, k) => ({ id, ts: `2026-06-14 12:00:00.12300${k + 1}+00` }));
    for (const { id, ts } of rows) {
      await client.system`update projects set updated_at = ${ts}::timestamptz where id = ${id}`;
    }
    const seen: string[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < 3; page++) {
      const query = cursor !== undefined ? { limit: 1, cursor } : { limit: 1 };
      const p = await service.listProjects(ctx, query);
      for (const item of p.items) seen.push(item.id);
      if (p.nextCursor === null) break;
      cursor = p.nextCursor;
    }
    expect(new Set(seen).size).toBe(3); // 跨页无重复
    expect([...seen].sort()).toEqual([...ids].sort()); // 集合相等 → 无遗漏（退化为只比 updated_at 会漏 2 个）
  });
});
