/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：验证AXMI32 标识符类型契约的核心行为、类型契约与回归场景。
 */

/**
 * AXMI-32 类型契约 mock 自测（DoD：stub Repository + 正常/跨租户两类输入，断言 service facade 行为）。
 *
 * 这里不连 PG：用内存 Map 当「单张 projects 表」，stub Repository 按 ctx.tenantId 过滤行来模拟 RLS 隔离；
 * 再用一个最小参考 ProjectService 演示契约——createProject 出 domain record、getProject 跨租户映射 not_found。
 * 真实 PG Repository / Service 实现是 A.05 / A.08，本测试用内存替身证明 A.03 的类型契约自洽且可实现，并随契约演进同步。
 */
import { describe, expect, it } from "vitest";

import { ERROR_HTTP_STATUS } from "@narrative-maestro/shared";
import type { ErrorCode } from "@narrative-maestro/shared";
import type {
  CommandContext,
  CreateProjectCommand,
  ProjectId,
  ProjectRecord,
  ProjectRepository,
  ProjectService,
  RequestContext,
  TenantContext
} from "@narrative-maestro/core";

// 测试用错误：携带稳定 ErrorCode（生产里由 A.06 的 AppError 取代）。
class ContractError extends Error {
  readonly errorCode: ErrorCode;
  constructor(errorCode: ErrorCode) {
    super(errorCode);
    this.name = "ContractError";
    this.errorCode = errorCode;
  }
}

// 跨租户共享的内存「表」+ 按 ctx 作用域的 stub Repository（模拟 RLS：他租户行当作不存在）。
function makeProjectStore(): (ctx: TenantContext) => ProjectRepository {
  const rows = new Map<string, ProjectRecord>();
  const visible = (ctx: TenantContext, row: ProjectRecord | undefined): ProjectRecord | null => {
    if (row === undefined) {
      return null;
    }
    if (row.tenantId !== ctx.tenantId || row.deletedAt !== null) {
      return null;
    }
    return row;
  };

  return (ctx) => ({
    listProjects: (input) =>
      Promise.resolve({
        items: [...rows.values()]
          .filter((r) => r.tenantId === ctx.tenantId && r.deletedAt === null)
          .slice(0, input.limit),
        nextCursor: null
      }),
    findProjectById: (projectId) => Promise.resolve(visible(ctx, rows.get(projectId))),
    insertProject: (input) => {
      const now = new Date("2026-06-03T00:00:00.000Z");
      const record: ProjectRecord = {
        id: input.id,
        tenantId: input.tenantId,
        title: input.title,
        templateId: input.templateId,
        status: "INSPIRATION",
        guidanceLevel: input.guidanceLevel,
        autoAdvance: input.autoAdvance,
        modelPreferences: {},
        styleConfig: {},
        monthlyCostLimitMicrounits: input.monthlyCostLimitMicrounits,
        currency: "CNY",
        gitRepoPath: input.gitRepoPath,
        deletedAt: null,
        createdAt: now,
        updatedAt: now
      };
      rows.set(record.id, record);
      return Promise.resolve(record);
    },
    updateProjectMetadata: (projectId, patch) => {
      const current = visible(ctx, rows.get(projectId));
      if (current === null) {
        return Promise.resolve(null);
      }
      const next: ProjectRecord = {
        ...current,
        title: patch.title ?? current.title,
        guidanceLevel: patch.guidanceLevel ?? current.guidanceLevel,
        autoAdvance: patch.autoAdvance ?? current.autoAdvance,
        monthlyCostLimitMicrounits: patch.monthlyCostLimitMicrounits ?? current.monthlyCostLimitMicrounits,
        modelPreferences: patch.modelPreferences ?? current.modelPreferences,
        styleConfig: patch.styleConfig ?? current.styleConfig,
        updatedAt: new Date("2026-06-03T00:00:01.000Z")
      };
      rows.set(projectId, next);
      return Promise.resolve(next);
    },
    softDeleteProject: (projectId) => {
      const current = visible(ctx, rows.get(projectId));
      if (current === null) {
        return Promise.resolve(null);
      }
      const next: ProjectRecord = { ...current, deletedAt: new Date("2026-06-03T00:00:02.000Z") };
      rows.set(projectId, next);
      return Promise.resolve(next);
    }
  });
}

// 最小参考 ProjectService（演示 §8.1 / §6.1 / §10 契约；生产实现在 A.08 createProjectService）。
// 随契约演进同步：createProject 现返回 IdempotentOutcome（首次=result），故参考实现包一层 { replayed:false, result }。
function makeReferenceProjectService(reposFor: (ctx: TenantContext) => ProjectRepository): ProjectService {
  let idSeq = 0;
  const makeId = (): ProjectId => {
    idSeq += 1;
    return `00000000-0000-7000-8000-${idSeq.toString().padStart(12, "0")}`;
  };

  return {
    createProject: async (ctx, _requestContext, command, opts) => {
      // operationType 是幂等作用域来源；service 在此校验它与本操作一致（CommandContext 契约点）。
      if (opts.operationType !== "project.create") {
        throw new ContractError("system.unknown");
      }
      const result = await reposFor(ctx).insertProject({
        id: makeId(),
        tenantId: ctx.tenantId,
        title: command.title,
        templateId: command.templateId,
        guidanceLevel: command.guidanceLevel,
        autoAdvance: command.autoAdvance,
        monthlyCostLimitMicrounits: command.monthlyCostLimitMicrounits ?? 30_000_000,
        gitRepoPath: `gitea-internal/${ctx.tenantId}/project.git`
      });
      // 参考实现只演示首次成功形态；replay 机制由生产 withIdempotentUnitOfWork 承担（见 idempotent-uow.test.ts）。
      return { replayed: false, result };
    },
    listProjects: (ctx, query) => reposFor(ctx).listProjects(query),
    getProject: async (ctx, projectId) => {
      const found = await reposFor(ctx).findProjectById(projectId);
      // 跨租户 → Repository 返回 null → service 映射为 project.not_found（不暴露资源存在性，§6.1/§10）。
      if (found === null) {
        throw new ContractError("project.not_found");
      }
      return found;
    },
    patchProject: async (ctx, _requestContext, projectId, command) => {
      const updated = await reposFor(ctx).updateProjectMetadata(projectId, command);
      if (updated === null) {
        throw new ContractError("project.not_found");
      }
      return updated;
    },
    deleteProject: async (ctx, _requestContext, projectId) => {
      const deleted = await reposFor(ctx).softDeleteProject(projectId);
      if (deleted === null) {
        throw new ContractError("project.not_found");
      }
    }
  };
}

const TENANT_A = "00000000-0000-7000-8000-00000000000a";
const TENANT_B = "00000000-0000-7000-8000-00000000000b";
const USER_A = "00000000-0000-7000-8000-0000000000a1";
const USER_B = "00000000-0000-7000-8000-0000000000b1";
const ctxA: TenantContext = { tenantId: TENANT_A, userId: USER_A };
const ctxB: TenantContext = { tenantId: TENANT_B, userId: USER_B };

const mkReq = (): RequestContext => ({
  requestId: "req-1",
  traceId: "trace-1",
  startedAt: new Date("2026-06-03T00:00:00.000Z")
});
const mkCmd = (title: string): CreateProjectCommand => ({
  title,
  templateId: "xuanhuan",
  guidanceLevel: "balanced",
  autoAdvance: false
});
const mkOpts = (): CommandContext => ({
  operationType: "project.create",
  idempotencyKey: "project.create:00000000-0000-7000-8000-000000000001"
});

describe("AXMI-32 类型契约 — service facade 行为（mock 自测）", () => {
  it("正常：createProject 返回带本租户 tenantId 的 ProjectRecord", async () => {
    const service = makeReferenceProjectService(makeProjectStore());
    const outcome = await service.createProject(ctxA, mkReq(), mkCmd("我的小说"), mkOpts());
    if (outcome.replayed) {
      throw new Error("参考实现首次执行应 replayed=false");
    }
    const created = outcome.result;
    expect(created.tenantId).toBe(TENANT_A);
    expect(created.title).toBe("我的小说");
    expect(created.status).toBe("INSPIRATION");
    expect(created.currency).toBe("CNY");
    expect(created.monthlyCostLimitMicrounits).toBe(30_000_000);
    expect(created.gitRepoPath).toContain(TENANT_A);
  });

  it("跨租户：B 用裸 ID 读 A 的项目 → project.not_found（RLS 替身返回 null）", async () => {
    const store = makeProjectStore();
    const service = makeReferenceProjectService(store);
    const outcome = await service.createProject(ctxA, mkReq(), mkCmd("A 的项目"), mkOpts());
    if (outcome.replayed) {
      throw new Error("参考实现首次执行应 replayed=false");
    }
    const created = outcome.result;
    // A 自己能读到
    await expect(service.getProject(ctxA, created.id)).resolves.toMatchObject({
      id: created.id,
      tenantId: TENANT_A
    });
    // B 用裸 ID 读 → 当作不存在
    await expect(service.getProject(ctxB, created.id)).rejects.toMatchObject({
      errorCode: "project.not_found"
    });
  });

  it("错误码映射入口：ErrorCode → HTTP status（ABI）", () => {
    expect(ERROR_HTTP_STATUS["project.not_found"]).toBe(404);
    expect(ERROR_HTTP_STATUS["request.idempotency_conflict"]).toBe(409);
    expect(ERROR_HTTP_STATUS["system.unknown"]).toBe(500);
  });
});
