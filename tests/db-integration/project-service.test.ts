/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：使用真实 PostgreSQL 验证项目应用服务的事务、权限与回归边界。
 */

/**
 * A.08 ProjectService 真 PG 集成矩阵：在真库上验证 create(UoW)/list/get/patch/delete 的契约行为。
 * 需 docker PG + db:migrate + db:roles；用 `pnpm test:db` 跑。每个用例造全新 tenant 自隔离。
 *
 * 覆盖：① createProject 首次落库 + 同 key 同 hash 重放（不重复执行、createRepo 不再调）
 *      ② title 唯一冲突 → DomainError(final) 不落库 + 重放原 409 错误体
 *      ③ getProject 跨租户 / 不存在 → project.not_found ④ patchProject 改名 + 软删后 not_found
 *      ⑤ deleteProject 软删幂等（再删 not_found）⑥ listProjects 分页
 *      ⑦ #73 建仓成功后 tx2 失败 / 建仓后响应丢失，重试均复用首次跨存储身份。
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
  IdempotencyCommittedResultMismatchError,
  loadDbPoolConfigFromEnv
} from "@narrative-maestro/core";
import type {
  AuthService,
  ChapterService,
  CommandContext,
  CreateProjectCommand,
  CreateRepoInput,
  DbClient,
  DeleteRepoInput,
  GitRepoProvisioner,
  ProjectRecord,
  ProjectService,
  RequestContext,
  RuleService,
  TenantRecord,
  TenantContext,
  UserRecord,
  WithSystemTransaction,
  WithTenantTransaction
} from "@narrative-maestro/core";
import type { OperationType } from "@narrative-maestro/shared";
import { createUuidV7, ProjectPatchRequestSchema } from "@narrative-maestro/shared";

import { createApp } from "../../apps/api/src/app.ts";
import { createUnexpectedOutlineService } from "../helpers/outline-service.ts";
import { projectRecordToResource } from "../../apps/api/src/lib/wire/project-mapper.ts";
import { createUnexpectedDirectorSideService } from "../helpers/director-side-service.ts";
import { createUnexpectedReviewerService } from "../helpers/reviewer-service.ts";
import { loadAppConfig } from "../../apps/api/src/config/env.ts";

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

function createProjectServiceForRecovery(
  uowTransaction: WithTenantTransaction,
  gitRepoProvisioner: GitRepoProvisioner,
  onBackgroundError?: (context: string, err: unknown) => void
): ProjectService {
  const { withIdempotentUnitOfWork } = createIdempotentUnitOfWork({
    withTenantTransaction: uowTransaction,
    ...(onBackgroundError === undefined ? {} : { onBackgroundError })
  });
  return createProjectService({
    withTenantTransaction,
    withIdempotentUnitOfWork,
    gitRepoProvisioner,
    toProjectSnapshot
  });
}

function createProjectApi(ctx: TenantContext) {
  const now = new Date("2026-07-18T00:00:00.000Z");
  const user: UserRecord = {
    id: ctx.userId,
    name: "NUL 边界测试用户",
    email: `${ctx.userId}@test.local`,
    emailVerified: null,
    image: null,
    timezone: "Asia/Shanghai",
    createdAt: now,
    updatedAt: now
  };
  const tenant: TenantRecord = {
    id: ctx.tenantId,
    name: "NUL 边界测试工作区",
    ownerUserId: ctx.userId,
    plan: "free",
    createdAt: now
  };
  const reject = (): Promise<never> => Promise.reject(new Error("本测试不应调用该 service 方法"));
  const authService: AuthService = {
    ensureDefaultTenant: () => Promise.resolve(tenant),
    startSession: reject,
    resolveSession: (token) => Promise.resolve(token === "good" ? { user, tenant } : null),
    endSession: () => Promise.resolve()
  };
  const chapterService: ChapterService = {
    createChapter: reject,
    createReviewDecision: reject,
    saveDraft: reject,
    getChapter: reject,
    getChapterDetail: reject,
    getChapterWithContent: reject,
    listChapters: reject,
    publish: reject,
    revert: reject,
    listVersions: reject,
    getVersion: reject,
    diffVersions: reject
  };
  const ruleService: RuleService = {
    createRule: reject,
    listRules: reject,
    patchRule: reject
  };
  return createApp({
    authService,
    projectService: service,
    chapterService,
    ruleService,
    outlineService: createUnexpectedOutlineService(),
    directorService: {
      listMessages: reject,
      createMessage: reject,
      advanceStage: reject,
      close: () => Promise.resolve()
    },
    directorSideService: createUnexpectedDirectorSideService(),
    writerGenerationService: { startGeneration: reject, close: () => Promise.resolve() },
    reviewerService: createUnexpectedReviewerService(),
    config: loadAppConfig({ NODE_ENV: "test" })
  });
}

async function poisonCommittedIdempotencyAsRetryable(
  ctx: TenantContext,
  idempotencyKey: string
): Promise<void> {
  // 模拟 #94 修复前：tx2 已提交 succeeded，但客户端收到 commit 错误后，旧 tx3 无条件把同一行覆写成 retryable。
  await client.system`
    update idempotency_keys
    set status = 'failed_retryable',
        response_status = 500,
        response_body = ${JSON.stringify({ error_code: "system.unknown", params: {} })}::jsonb,
        error_code = 'system.unknown',
        updated_at = now()
    where tenant_id = ${ctx.tenantId}
      and user_id = ${ctx.userId}
      and idempotency_key = ${idempotencyKey}
  `;
}

describe("A.08 ProjectService 真 PG", () => {
  it("#86 API 拒绝 NUL 后不创建幂等记录，也不调用 Gitea 建仓", async () => {
    const ctx = await seedTenant();
    const idempotencyKey = `project.create:${createUuidV7()}`;
    const app = createProjectApi(ctx);
    const response = await app.request("/api/v1/projects", {
      method: "POST",
      headers: {
        Cookie: "nm.session=good; nm.csrf=csrf1",
        "X-CSRF-Token": "csrf1",
        "Content-Type": "application/json",
        "Idempotency-Key": idempotencyKey
      },
      body: JSON.stringify({
        title: "坏\u0000标题",
        template_id: "xuanhuan",
        guidance_level: "balanced",
        auto_advance: false
      })
    });

    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error_code: "request.validation_failed" });
    expect(createRepo).not.toHaveBeenCalled();
    expect(deleteRepo).not.toHaveBeenCalled();
    expect((await service.listProjects(ctx, { limit: 50 })).items).toHaveLength(0);

    const idempotencyRows = await client.system<{ status: string }[]>`
      select status
      from idempotency_keys
      where tenant_id = ${ctx.tenantId}
        and user_id = ${ctx.userId}
        and idempotency_key = ${idempotencyKey}
    `;
    expect(idempotencyRows).toHaveLength(0);
  });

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
    const mainConversation = await withTenantTransaction(ctx, (db) =>
      db.conversations.findMainByProject(out1.result.id)
    );
    expect(mainConversation).toMatchObject({
      tenantId: ctx.tenantId,
      projectId: out1.result.id,
      revision: 0,
      lastMessageId: null,
      contextSnapshot: {},
      deletedAt: null
    });
    if (mainConversation === null) throw new Error("创建项目必须同事务创建唯一主 conversation");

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

    // replay 不得重复造默认卷/主会话或重复 append；三条创建事件分属 project / volume / conversation 流。
    const projectEvents = await withTenantTransaction(ctx, (db) =>
      db.eventStore.list({ entityRef: { kind: "project", id: out1.result.id }, limit: 10 })
    );
    expect(projectEvents).toHaveLength(1);
    expect(projectEvents[0]).toMatchObject({
      kind: "project.created",
      kindVersion: 3,
      payload: {
        project_id: out1.result.id,
        title: "我的书",
        template_id: "xuanhuan",
        git_repo_path: `repos/${out1.result.id}`,
        default_volume_id: defaultVolume.id,
        main_conversation_id: mainConversation.id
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
    const conversationEvents = await withTenantTransaction(ctx, (db) =>
      db.eventStore.list({ entityRef: { kind: "conversation", id: mainConversation.id }, limit: 10 })
    );
    expect(conversationEvents).toHaveLength(1);
    expect(conversationEvents[0]).toMatchObject({
      kind: "conversation.created",
      kindVersion: 1,
      payload: {
        conversation_id: mainConversation.id,
        project_id: out1.result.id
      }
    });
  });

  it("#94 tx2 已提交但客户端收到 commit 错误 → 当前请求 replay success，重试不重复仓/项目/卷/事件", async () => {
    const ctx = await seedTenant();
    const opts = mkOpts("project.create");
    const command = mkCmd("歧义提交自愈");
    const repos = new Set<string>();
    const ambiguousCreateRepo = vi.fn<(input: CreateRepoInput) => Promise<void>>((input) => {
      repos.add(input.gitRepoPath);
      return Promise.resolve();
    });
    const ambiguousDeleteRepo = vi.fn<(input: DeleteRepoInput) => Promise<void>>((input) => {
      repos.delete(input.gitRepoPath);
      return Promise.resolve();
    });
    let transactionCalls = 0;
    const ambiguousCommitTransaction: WithTenantTransaction = async (transactionCtx, fn) => {
      transactionCalls += 1;
      const call = transactionCalls;
      const result = await withTenantTransaction(transactionCtx, fn);
      // 1=begin，2=recover(not_found)，3=tx2。真实 tx2 resolve/COMMIT 后再抛，模拟连接在提交确认时断开。
      if (call === 3) throw new Error("injected project tx2 response loss after commit");
      return result;
    };
    const ambiguousService = createProjectServiceForRecovery(ambiguousCommitTransaction, {
      createRepo: ambiguousCreateRepo,
      deleteRepo: ambiguousDeleteRepo
    });

    const current = await ambiguousService.createProject(ctx, mkReq(), command, opts);
    expect(current.replayed).toBe(true);
    if (!current.replayed) throw new Error("歧义提交应由持久化成功终态自愈为 replay");
    const snapshot = current.responseBody as { id: string; title: string; status: string };
    expect(current).toEqual({
      replayed: true,
      responseStatus: 201,
      responseBody: { id: snapshot.id, title: command.title, status: "INSPIRATION" }
    });
    expect(ambiguousCreateRepo).toHaveBeenCalledOnce();
    expect(ambiguousDeleteRepo).not.toHaveBeenCalled();
    expect(repos).toEqual(new Set([`repos/${snapshot.id}`]));

    const retry = await ambiguousService.createProject(ctx, mkReq(), command, opts);
    expect(retry).toEqual(current);
    expect(ambiguousCreateRepo).toHaveBeenCalledOnce();
    expect(ambiguousDeleteRepo).not.toHaveBeenCalled();
    const projects = await ambiguousService.listProjects(ctx, { limit: 50 });
    expect(projects.items.map((project) => project.id)).toEqual([snapshot.id]);
    const defaultVolume = await withTenantTransaction(ctx, (db) =>
      db.volumes.findDefaultByProject(snapshot.id)
    );
    if (defaultVolume === null) throw new Error("歧义提交项目缺默认卷");
    const mainConversation = await withTenantTransaction(ctx, (db) =>
      db.conversations.findMainByProject(snapshot.id)
    );
    if (mainConversation === null) throw new Error("歧义提交项目缺主 conversation");
    const [projectEvents, volumeEvents, conversationEvents] = await withTenantTransaction(ctx, async (db) =>
      Promise.all([
        db.eventStore.list({ entityRef: { kind: "project", id: snapshot.id }, limit: 10 }),
        db.eventStore.list({ entityRef: { kind: "volume", id: defaultVolume.id }, limit: 10 }),
        db.eventStore.list({ entityRef: { kind: "conversation", id: mainConversation.id }, limit: 10 })
      ])
    );
    expect(projectEvents.map((event) => event.kind)).toEqual(["project.created"]);
    expect(volumeEvents.map((event) => event.kind)).toEqual(["volume.created"]);
    expect(conversationEvents.map((event) => event.kind)).toEqual(["conversation.created"]);

    const rows = await client.system<{ status: string; resource_id: string | null }[]>`
      select status, resource_id
      from idempotency_keys
      where tenant_id = ${ctx.tenantId}
        and user_id = ${ctx.userId}
        and idempotency_key = ${opts.idempotencyKey}
    `;
    expect(rows).toEqual([{ status: "succeeded", resource_id: snapshot.id }]);
  });

  it("#94 历史 poisoned retryable 精确匹配 → 补回 succeeded，不再调用 Gitea 或重插业务数据", async () => {
    const ctx = await seedTenant();
    const opts = mkOpts("project.create");
    const command = mkCmd("历史成功恢复");
    const first = await service.createProject(ctx, mkReq(), command, opts);
    if (first.replayed) throw new Error("fixture 首次创建应成功");
    const defaultVolume = await withTenantTransaction(ctx, (db) =>
      db.volumes.findDefaultByProject(first.result.id)
    );
    if (defaultVolume === null) throw new Error("fixture 缺默认卷");
    const mainConversation = await withTenantTransaction(ctx, (db) =>
      db.conversations.findMainByProject(first.result.id)
    );
    if (mainConversation === null) throw new Error("fixture 缺主 conversation");
    await poisonCommittedIdempotencyAsRetryable(ctx, opts.idempotencyKey);
    createRepo.mockClear();
    deleteRepo.mockClear();

    const recovered = await service.createProject(ctx, mkReq(), command, opts);
    expect(recovered).toEqual({
      replayed: true,
      responseStatus: 201,
      responseBody: { id: first.result.id, title: command.title, status: "INSPIRATION" }
    });
    expect(createRepo).not.toHaveBeenCalled();
    expect(deleteRepo).not.toHaveBeenCalled();
    expect((await service.listProjects(ctx, { limit: 50 })).items).toHaveLength(1);
    const projectEvents = await withTenantTransaction(ctx, (db) =>
      db.eventStore.list({ entityRef: { kind: "project", id: first.result.id }, limit: 10 })
    );
    const volumeEvents = await withTenantTransaction(ctx, (db) =>
      db.eventStore.list({ entityRef: { kind: "volume", id: defaultVolume.id }, limit: 10 })
    );
    const conversationEvents = await withTenantTransaction(ctx, (db) =>
      db.eventStore.list({ entityRef: { kind: "conversation", id: mainConversation.id }, limit: 10 })
    );
    expect(projectEvents.map((event) => event.kind)).toEqual(["project.created"]);
    expect(volumeEvents.map((event) => event.kind)).toEqual(["volume.created"]);
    expect(conversationEvents.map((event) => event.kind)).toEqual(["conversation.created"]);

    const rows = await client.system<
      { status: string; response_status: number | null; resource_id: string | null }[]
    >`
      select status, response_status, resource_id
      from idempotency_keys
      where tenant_id = ${ctx.tenantId}
        and user_id = ${ctx.userId}
        and idempotency_key = ${opts.idempotencyKey}
    `;
    expect(rows).toEqual([{ status: "succeeded", response_status: 201, resource_id: first.result.id }]);
  });

  it("#94 poisoned 主资源不匹配 → final 500 + 告警，不调用/删除 Gitea、不改业务行", async () => {
    const ctx = await seedTenant();
    const opts = mkOpts("project.create");
    const command = mkCmd("不匹配冻结");
    const mismatchCreateRepo = vi.fn<(input: CreateRepoInput) => Promise<void>>(() => Promise.resolve());
    const mismatchDeleteRepo = vi.fn<(input: DeleteRepoInput) => Promise<void>>(() => Promise.resolve());
    const onBackgroundError = vi.fn<(context: string, err: unknown) => void>();
    const mismatchService = createProjectServiceForRecovery(
      withTenantTransaction,
      { createRepo: mismatchCreateRepo, deleteRepo: mismatchDeleteRepo },
      onBackgroundError
    );
    const first = await mismatchService.createProject(ctx, mkReq(), command, opts);
    if (first.replayed) throw new Error("fixture 首次创建应成功");
    await mismatchService.patchProject(ctx, mkReq(), first.result.id, { autoAdvance: true });
    await poisonCommittedIdempotencyAsRetryable(ctx, opts.idempotencyKey);
    mismatchCreateRepo.mockClear();
    mismatchDeleteRepo.mockClear();

    await expect(mismatchService.createProject(ctx, mkReq(), command, opts)).rejects.toBeInstanceOf(
      IdempotencyCommittedResultMismatchError
    );
    expect(onBackgroundError).toHaveBeenCalledOnce();
    expect(onBackgroundError.mock.calls[0]?.[0]).toBe("idempotency.recoverCommittedResult");
    expect(mismatchCreateRepo).not.toHaveBeenCalled();
    expect(mismatchDeleteRepo).not.toHaveBeenCalled();
    await expect(mismatchService.getProject(ctx, first.result.id)).resolves.toMatchObject({
      autoAdvance: true
    });

    const replay = await mismatchService.createProject(ctx, mkReq(), command, opts);
    expect(replay).toEqual({
      replayed: true,
      responseStatus: 500,
      responseBody: { error_code: "system.unknown", params: {} }
    });
    expect(mismatchCreateRepo).not.toHaveBeenCalled();
    expect(mismatchDeleteRepo).not.toHaveBeenCalled();
    const rows = await client.system<{ status: string }[]>`
      select status
      from idempotency_keys
      where tenant_id = ${ctx.tenantId}
        and user_id = ${ctx.userId}
        and idempotency_key = ${opts.idempotencyKey}
    `;
    expect(rows).toEqual([{ status: "failed_final" }]);
  });

  it("#73 建仓成功后 tx2 失败 → 同 key 重试复用首次 project/default-volume/path，fake 中始终只有一个 repo", async () => {
    const ctx = await seedTenant();
    const opts = mkOpts("project.create");
    const command = mkCmd("tx2 故障恢复");
    const repos = new Set<string>();
    const paths: string[] = [];
    const createRepoAfterSuccess = vi.fn<(input: CreateRepoInput) => Promise<void>>((input) => {
      paths.push(input.gitRepoPath);
      repos.add(input.gitRepoPath);
      return Promise.resolve();
    });
    const deleteRepoAfterSuccess = vi.fn<(input: DeleteRepoInput) => Promise<void>>((input) => {
      repos.delete(input.gitRepoPath);
      return Promise.resolve();
    });
    const fakeProvisioner: GitRepoProvisioner = {
      createRepo: createRepoAfterSuccess,
      deleteRepo: deleteRepoAfterSuccess
    };

    let transactionCalls = 0;
    const failTx2Once: WithTenantTransaction = (transactionCtx, fn) => {
      transactionCalls += 1;
      // #94 后顺序：1=tx1 begin，2=恢复短事务(not_found)，3=tx2，4=失败 CAS。只在首次 tx2 前注入 PG 抖动。
      if (transactionCalls === 3) {
        return Promise.reject(new Error("injected tx2 failure after repo creation"));
      }
      return withTenantTransaction(transactionCtx, fn);
    };
    const recoveryService = createProjectServiceForRecovery(failTx2Once, fakeProvisioner);

    await expect(recoveryService.createProject(ctx, mkReq(), command, opts)).rejects.toThrow(
      "injected tx2 failure after repo creation"
    );
    expect(paths).toHaveLength(1);
    expect(repos.size).toBe(1); // createRepo 已成功，tx2 失败不能补偿 retryable 副作用。
    expect(deleteRepoAfterSuccess).not.toHaveBeenCalled();
    expect((await recoveryService.listProjects(ctx, { limit: 50 })).items).toHaveLength(0);

    const failedRows = await client.system<
      {
        status: string;
        project_id: string | null;
        default_volume_id: string | null;
        resource_id: string | null;
      }[]
    >`
      select
        status,
        operation_context ->> 'project_id' as project_id,
        operation_context ->> 'default_volume_id' as default_volume_id,
        resource_id
      from idempotency_keys
      where tenant_id = ${ctx.tenantId}
        and user_id = ${ctx.userId}
        and idempotency_key = ${opts.idempotencyKey}
    `;
    expect(failedRows).toHaveLength(1);
    const failed = failedRows[0];
    if (failed?.project_id === null || failed?.project_id === undefined) {
      throw new Error("failed_retryable 须保留首次 project_id");
    }
    if (failed.default_volume_id === null) {
      throw new Error("failed_retryable 须保留首次 default_volume_id");
    }
    expect(failed).toMatchObject({ status: "failed_retryable", resource_id: null });
    expect(paths[0]).toBe(`repos/${failed.project_id}`);

    const recovered = await recoveryService.createProject(ctx, mkReq(), command, opts);
    if (recovered.replayed) throw new Error("failed_retryable reclaim 应重新执行而非 replay");
    expect(paths).toEqual([`repos/${failed.project_id}`, `repos/${failed.project_id}`]);
    expect(repos).toEqual(new Set([`repos/${failed.project_id}`]));
    expect(recovered.result.id).toBe(failed.project_id);
    expect(recovered.result.gitRepoPath).toBe(`repos/${failed.project_id}`);
    const defaultVolume = await withTenantTransaction(ctx, (db) =>
      db.volumes.findDefaultByProject(recovered.result.id)
    );
    expect(defaultVolume?.id).toBe(failed.default_volume_id);
    expect((await recoveryService.listProjects(ctx, { limit: 50 })).items).toHaveLength(1);
  });

  // 模拟 Gitea 已落仓，但调用方在收到成功响应前超时/断线：端口先记录真实副作用，再抛错误。
  it("#73 建仓已发生但响应丢失 → 同 key 重试 create-or-get 同一路径，fake 中不创建第二个 repo", async () => {
    const ctx = await seedTenant();
    const opts = mkOpts("project.create");
    const repos = new Set<string>();
    let loseFirstResponse = true;
    createRepo.mockImplementation((input) => {
      repos.add(input.gitRepoPath); // 外部副作用先发生。
      if (loseFirstResponse) {
        loseFirstResponse = false;
        return Promise.reject(new Error("gitea response lost after create"));
      }
      return Promise.resolve(); // retry 的 create-or-get 命中既有仓。
    });

    await expect(service.createProject(ctx, mkReq(), mkCmd("响应丢失"), opts)).rejects.toThrow(
      "gitea response lost after create"
    );
    // 钩子对调用方抛错 → tx2 尚未开始，但 fake 中仓库已经真实存在。
    expect((await service.listProjects(ctx, { limit: 50 })).items.length).toBe(0);
    expect(createRepo).toHaveBeenCalledOnce();
    expect(repos.size).toBe(1);
    const firstPath = createRepo.mock.calls[0]?.[0].gitRepoPath;
    if (firstPath === undefined) throw new Error("首次 createRepo 调用缺 path");
    expect(repos.has(firstPath)).toBe(true);

    // 同 key + 同 command 重试：恢复首次 context；create-or-get 对同一路径幂等成功，不产生第二个仓。
    const out = await service.createProject(ctx, mkReq(), mkCmd("响应丢失"), opts);
    expect(out.replayed).toBe(false);
    expect(createRepo).toHaveBeenCalledTimes(2);
    expect(createRepo.mock.calls[1]?.[0].gitRepoPath).toBe(firstPath);
    expect(repos).toEqual(new Set([firstPath]));
    if (out.replayed) throw new Error("期望 retryable reclaim 首次成功");
    expect(out.result.gitRepoPath).toBe(firstPath);
    expect(firstPath).toBe(`repos/${out.result.id}`);
    expect((await service.listProjects(ctx, { limit: 50 })).items.length).toBe(1);
    const defaultVolume = await withTenantTransaction(ctx, (db) =>
      db.volumes.findDefaultByProject(out.result.id)
    );
    const idempotencyRows = await client.system<{ operation_context: unknown; resource_id: string | null }[]>`
      select operation_context, resource_id
      from idempotency_keys
      where tenant_id = ${ctx.tenantId}
        and user_id = ${ctx.userId}
        and idempotency_key = ${opts.idempotencyKey}
    `;
    expect(idempotencyRows[0]).toEqual({
      operation_context: {
        v: 1,
        project_id: out.result.id,
        default_volume_id: defaultVolume?.id
      },
      resource_id: out.result.id
    });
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

  it("patchProject 改名撞 active title 唯一约束 → 稳定 project.title_conflict，原记录不变", async () => {
    const ctx = await seedTenant();
    const first = await service.createProject(ctx, mkReq(), mkCmd("甲"), mkOpts("project.create"));
    const second = await service.createProject(ctx, mkReq(), mkCmd("乙"), mkOpts("project.create"));
    if (first.replayed || second.replayed) throw new Error("应首次执行");

    await expect(service.patchProject(ctx, mkReq(), second.result.id, { title: "甲" })).rejects.toMatchObject(
      {
        code: "project.title_conflict",
        httpStatus: 409,
        params: { title: "甲" }
      }
    );
    await expect(service.getProject(ctx, second.result.id)).resolves.toMatchObject({ title: "乙" });
  });

  it("PATCH/DELETE 事件写入完整稳定 payload，并与业务写同事务可见", async () => {
    const ctx = await seedTenant();
    const out = await service.createProject(ctx, mkReq(), mkCmd("事件项目"), mkOpts("project.create"));
    if (out.replayed) throw new Error("应首次执行");

    await service.patchProject(ctx, mkReq(), out.result.id, {
      title: "事件项目改名",
      autoAdvance: true,
      modelPreferences: { model: "deepseek" },
      styleConfig: { pov: "limited" }
    });
    const patchEvents = await withTenantTransaction(ctx, (db) =>
      db.eventStore.list({
        entityRef: { kind: "project", id: out.result.id },
        kind: "project.metadata_updated",
        limit: 10
      })
    );
    expect(patchEvents).toHaveLength(1);
    expect(patchEvents[0]?.payload).toEqual({
      fields_changed: ["title", "auto_advance", "model_preferences", "style_config"]
    });

    await service.deleteProject(ctx, mkReq(), out.result.id);
    const deleteEvents = await withTenantTransaction(ctx, (db) =>
      db.eventStore.list({
        entityRef: { kind: "project", id: out.result.id },
        kind: "project.deleted",
        limit: 10
      })
    );
    expect(deleteEvents).toHaveLength(1);
    expect(deleteEvents[0]?.payload).toMatchObject({ project_id: out.result.id });
    const payload = deleteEvents[0]?.payload;
    const deletedAt =
      typeof payload === "object" && payload !== null && "deleted_at" in payload
        ? payload.deleted_at
        : undefined;
    expect(typeof deletedAt).toBe("string");
    expect(Number.isNaN(Date.parse(String(deletedAt)))).toBe(false);
  });

  it("Project 配置特殊键经入站、真实 PG 与出站映射无损往返", async () => {
    const ctx = await seedTenant();
    const created = await service.createProject(ctx, mkReq(), mkCmd("特殊键项目"), mkOpts("project.create"));
    if (created.replayed) throw new Error("应首次执行");
    const special = { ["__proto__"]: { sentinel: "project" }, constructor: "value" };
    const request = ProjectPatchRequestSchema.parse({ model_preferences: special, style_config: special });
    if (request.model_preferences === undefined || request.style_config === undefined) {
      throw new Error("配置字段应被保留");
    }
    await service.patchProject(ctx, mkReq(), created.result.id, {
      modelPreferences: request.model_preferences,
      styleConfig: request.style_config
    });
    const stored = await service.getProject(ctx, created.result.id);
    const wire = projectRecordToResource(stored);
    for (const object of [
      stored.modelPreferences,
      stored.styleConfig,
      wire.model_preferences,
      wire.style_config
    ]) {
      expect(Object.hasOwn(object, "__proto__")).toBe(true);
      expect(object["__proto__"]).toEqual({ sentinel: "project" });
      expect(object.constructor).toBe("value");
    }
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
    expect(JSON.parse(Buffer.from(cursor, "base64url").toString("utf8"))).toMatchObject({
      v: 1,
      sort: "updated_at_desc",
      updated_at: p1.items[0]?.updatedAt.toISOString(),
      id: p1.items[0]?.id
    });
    const p2 = await service.listProjects(ctx, { limit: 1, cursor });
    expect(p2.items.length).toBe(1);
    expect(p2.items[0]?.id).not.toBe(p1.items[0]?.id);
  });

  it("listProjects status 过滤下 keyset 无重复/漏项", async () => {
    const ctx = await seedTenant();
    const ids: string[] = [];
    for (const title of ["写作一", "写作二", "非写作"]) {
      const out = await service.createProject(ctx, mkReq(), mkCmd(title), mkOpts("project.create"));
      if (out.replayed) throw new Error("应首次执行");
      ids.push(out.result.id);
    }
    const writingOne = ids[0];
    const writingTwo = ids[1];
    if (writingOne === undefined || writingTwo === undefined) throw new Error("缺项目 fixture");
    await client.system`update projects set status = 'WRITING' where id in (${writingOne}, ${writingTwo})`;

    const first = await service.listProjects(ctx, { limit: 1, status: "WRITING" });
    if (first.nextCursor === null) throw new Error("过滤后两项应有第二页");
    const second = await service.listProjects(ctx, {
      limit: 1,
      status: "WRITING",
      cursor: first.nextCursor
    });
    const seen = [...first.items, ...second.items].map((item) => item.id);
    expect(new Set(seen).size).toBe(2);
    expect([...seen].sort()).toEqual([writingOne, writingTwo].sort());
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
    // 合法 base64url + 合法 JSON，但字段形状是 chapter-version 游标，projects 期望 updated_at_desc → schema
    // 校验失败（ZodError）→ invalid_cursor（非 500）。模拟前端把 A 列表游标误回传 B 列表接口。
    const crossCursor = Buffer.from(
      JSON.stringify({
        v: 1,
        sort: "created_at_desc",
        created_at: "2026-06-14T00:00:00.000Z",
        sha: "deadbeef"
      }),
      "utf8"
    ).toString("base64url");
    await expect(service.listProjects(ctx, { limit: 10, cursor: crossCursor })).rejects.toMatchObject({
      code: "request.invalid_cursor",
      httpStatus: 400
    });

    // pre-contract shorthand 不含 v/sort/完整字段名：按既有「缺字段即 invalid_cursor」规则一次性失效。
    const legacyShorthand = Buffer.from(
      JSON.stringify({ u: "2026-06-14T00:00:00.000Z", i: ctx.tenantId }),
      "utf8"
    ).toString("base64url");
    await expect(service.listProjects(ctx, { limit: 10, cursor: legacyShorthand })).rejects.toMatchObject({
      code: "request.invalid_cursor",
      httpStatus: 400
    });
  });

  it("listProjects：值级非法游标（含 PG 不接受的 year 0000）→ request.invalid_cursor（#27/#68 复核）", async () => {
    const ctx = await seedTenant();
    // 固定 payload 结构合法但排序键取值非法 → ZodError → invalid_cursor(400)，而非到 PG 强转才失败。
    // 强转才在 PG 报错冒泡成 system.unknown/500。
    const valueInvalid = Buffer.from(
      JSON.stringify({ v: 1, sort: "updated_at_desc", updated_at: "not-a-date", id: "not-a-uuid" }),
      "utf8"
    ).toString("base64url");
    await expect(service.listProjects(ctx, { limit: 10, cursor: valueInvalid })).rejects.toMatchObject({
      code: "request.invalid_cursor",
      httpStatus: 400
    });

    // z.iso.datetime() 会接受 year 0000，但 PG timestamptz 参数强转会抛 22008；必须在 schema 边界拒绝。
    const pgInvalid = Buffer.from(
      JSON.stringify({
        v: 1,
        sort: "updated_at_desc",
        updated_at: "0000-01-01T00:00:00.000Z",
        id: ctx.tenantId
      }),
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
