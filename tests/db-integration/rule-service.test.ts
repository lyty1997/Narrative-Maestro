/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：使用真实 PostgreSQL 验证规则应用服务的事务、权限与回归边界。
 */

/**
 * Rules 纵切真 PG 回归：真实默认卷解析、create 幂等/冲突、列表 keyset/过滤、PATCH revision CAS，
 * 以及 rules.created / rules.updated 与业务行的原子落库。每个用例造独立 tenant/project。
 */
import { Buffer } from "node:buffer";

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";

import {
  buildSystemDb,
  buildTenantDb,
  ConflictDomainError,
  createDbClient,
  createIdempotentUnitOfWork,
  createPgTransactions,
  createRuleService,
  loadDbPoolConfigFromEnv
} from "@narrative-maestro/core";
import type {
  CommandContext,
  CreateRuleCommand,
  DbClient,
  ProjectId,
  ProjectInsert,
  RequestContext,
  RuleRecord,
  RuleService,
  TenantContext,
  VolumeId,
  WithSystemTransaction,
  WithTenantTransaction
} from "@narrative-maestro/core";
import {
  createUuidV7,
  RuleCreateRequestSchema,
  RulePatchRequestSchema,
  RuleResourceSchema
} from "@narrative-maestro/shared";

import { ruleRecordToResource } from "../../apps/api/src/lib/wire/rule-mapper.ts";

let client: DbClient;
let withTenantTransaction: WithTenantTransaction;
let withSystemTransaction: WithSystemTransaction;
let service: RuleService;
const defaultVolumeByProject = new Map<ProjectId, VolumeId>();

const toRuleSnapshot = (rule: RuleRecord): unknown => ({
  id: rule.id,
  project_id: rule.projectId,
  volume_id: rule.volumeId,
  chapter_number: rule.chapterNumber,
  detailed_outline: rule.detailedOutline,
  writing_constraints: rule.writingConstraints,
  hook_design: rule.hookDesign,
  revision: rule.revision
});

beforeAll(async () => {
  client = await createDbClient(loadDbPoolConfigFromEnv(process.env));
  const tx = createPgTransactions({ client, buildTenantDb, buildSystemDb });
  withTenantTransaction = tx.withTenantTransaction;
  withSystemTransaction = tx.withSystemTransaction;
  const { withIdempotentUnitOfWork } = createIdempotentUnitOfWork({
    withTenantTransaction: tx.withTenantTransaction
  });
  service = createRuleService({
    withTenantTransaction: tx.withTenantTransaction,
    withIdempotentUnitOfWork,
    toRuleSnapshot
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

async function seedProject(ctx: TenantContext): Promise<ProjectId> {
  const id = createUuidV7();
  const defaultVolumeId = createUuidV7();
  const project: ProjectInsert = {
    id,
    tenantId: ctx.tenantId,
    title: `p-${id}`,
    templateId: "xuanhuan",
    guidanceLevel: "balanced",
    autoAdvance: false,
    monthlyCostLimitMicrounits: 30_000_000,
    gitRepoPath: `repos/${id}`
  };
  await withTenantTransaction(ctx, async (db) => {
    await db.projects.insertProject(project);
    await db.volumes.insertVolume({
      id: defaultVolumeId,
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
  defaultVolumeByProject.set(id, defaultVolumeId);
  return id;
}

function defaultVolumeId(projectId: ProjectId): VolumeId {
  const volumeId = defaultVolumeByProject.get(projectId);
  if (volumeId === undefined) throw new Error(`project ${projectId} 缺默认卷 fixture`);
  return volumeId;
}

async function seedVolume(ctx: TenantContext, projectId: ProjectId, volumeNumber: number): Promise<VolumeId> {
  const id = createUuidV7();
  await withTenantTransaction(ctx, (db) =>
    db.volumes.insertVolume({
      id,
      tenantId: ctx.tenantId,
      projectId,
      volumeNumber,
      title: `第${String(volumeNumber)}卷`,
      goal: "",
      conflict: "",
      climax: "",
      hook: "",
      chapterRange: "[1,100001)",
      relatedPlotlines: [],
      metadata: {}
    })
  );
  return id;
}

function mkReq(): RequestContext {
  return { requestId: createUuidV7(), traceId: createUuidV7(), startedAt: new Date() };
}

function mkOpts(): CommandContext {
  return { operationType: "rule.create", idempotencyKey: `rule.create:${createUuidV7()}` };
}

function mkCmd(projectId: ProjectId, chapterNumber: number, detailedOutline: string): CreateRuleCommand {
  return {
    projectId,
    chapterNumber,
    detailedOutline,
    writingConstraints: { pov: "limited", banned: ["ooc"] },
    hookDesign: { ending: "cliffhanger" }
  };
}

function ruleEvents(ctx: TenantContext, ruleId: string) {
  return withTenantTransaction(ctx, (db) =>
    db.eventStore.list({ entityRef: { kind: "rule", id: ruleId }, limit: 20 })
  );
}

async function seedOutline(ctx: TenantContext, projectId: ProjectId): Promise<string> {
  const id = createUuidV7();
  await withTenantTransaction(ctx, (db) =>
    db.outlines.insertOutline({
      id,
      tenantId: ctx.tenantId,
      projectId,
      parentId: null,
      orderIndex: 0,
      nodeType: "act",
      title: "关联节点",
      body: "",
      metadata: {}
    })
  );
  return id;
}

function hookFor(outlineId: string): Record<string, unknown> {
  return {
    author_intents: [{ id: createUuidV7(), kind: "suspense", summary: "悬念", related_outline_id: outlineId }]
  };
}

describe("RuleService 真 PG", () => {
  it("PATCH 修改其他 hook 时保留未编辑的历史意图原文，新增和编辑意图才规范化", async () => {
    const ctx = await seedTenant();
    const projectId = await seedProject(ctx);
    const created = await service.createRule(ctx, mkReq(), mkCmd(projectId, 1, "细纲"), mkOpts());
    if (created.replayed) throw new Error("应首次执行");
    const legacy = { id: createUuidV7(), kind: "suspense", summary: "  历史原文  " };
    const edited = { id: createUuidV7(), kind: "suspense", summary: "  旧意图  " };
    await client.system`update rules set hook_design = ${JSON.stringify({ author_intents: [legacy, edited], ending: "旧" })}::jsonb where id = ${created.result.id}`;
    const added = { id: createUuidV7(), kind: "suspense", summary: "  新意图  " };
    const body = RulePatchRequestSchema.parse({
      revision: 1,
      hook_design: {
        author_intents: [legacy, { ...edited, summary: "  已编辑  " }, added],
        ending: "新"
      }
    });
    if (body.hook_design === undefined) throw new Error("测试缺少 hook_design");
    const updated = await service.patchRule(ctx, mkReq(), {
      ruleId: created.result.id,
      revision: body.revision,
      hookDesign: body.hook_design
    });
    expect(updated.hookDesign).toEqual({
      author_intents: [legacy, { ...edited, summary: "已编辑" }, { ...added, summary: "新意图" }],
      ending: "新"
    });
    const stored = await withTenantTransaction(ctx, (db) => db.rules.findRuleById(created.result.id));
    expect(stored?.hookDesign).toEqual(updated.hookDesign);
    await expect(
      service.patchRule(ctx, mkReq(), {
        ruleId: created.result.id,
        revision: 1,
        hookDesign: body.hook_design
      })
    ).rejects.toMatchObject({ code: "rule.revision_conflict" });
  });
  it("创建和 PATCH 只接受同租户同项目的活动 Outline 引用", async () => {
    const ctx = await seedTenant();
    const foreignTenant = await seedTenant();
    const projectId = await seedProject(ctx);
    const siblingProject = await seedProject(ctx);
    const foreignProject = await seedProject(foreignTenant);
    const own = await seedOutline(ctx, projectId);
    const otherProject = await seedOutline(ctx, siblingProject);
    const otherTenant = await seedOutline(foreignTenant, foreignProject);
    const missing = createUuidV7();
    const validHook = hookFor(own);

    const created = await service.createRule(
      ctx,
      mkReq(),
      { ...mkCmd(projectId, 1, "细纲"), hookDesign: validHook },
      mkOpts()
    );
    if (created.replayed) throw new Error("应首次执行");
    expect(created.result.hookDesign).toEqual(validHook);
    const noOp = await service.patchRule(ctx, mkReq(), {
      ruleId: created.result.id,
      revision: 1,
      hookDesign: validHook
    });
    expect(noOp.revision).toBe(1);

    for (const id of [otherProject, otherTenant, missing]) {
      await expect(
        service.createRule(
          ctx,
          mkReq(),
          { ...mkCmd(projectId, 2, "拒绝"), hookDesign: hookFor(id) },
          mkOpts()
        )
      ).rejects.toMatchObject({ code: "outline.not_found", httpStatus: 404 });
      await expect(
        service.patchRule(ctx, mkReq(), { ruleId: created.result.id, revision: 1, hookDesign: hookFor(id) })
      ).rejects.toMatchObject({ code: "outline.not_found", httpStatus: 404 });
    }
    await client.system`update outlines set deleted_at = now() where id = ${own}`;
    // 同一版本省略钩子仍是 no-op，显式提交钩子则必须验证引用当前有效。
    await expect(
      service.patchRule(ctx, mkReq(), { ruleId: created.result.id, revision: 1 })
    ).resolves.toMatchObject({ revision: 1, hookDesign: validHook });
    await expect(
      service.patchRule(ctx, mkReq(), { ruleId: created.result.id, revision: 1, hookDesign: validHook })
    ).rejects.toMatchObject({ code: "outline.not_found", httpStatus: 404 });
    const stored = (await service.listRules(ctx, projectId, { limit: 10 })).items;
    expect(stored).toHaveLength(1);
    expect(stored[0]).toMatchObject({ revision: 1, hookDesign: validHook });
    expect((await ruleEvents(ctx, created.result.id)).map((event) => event.kind)).toEqual(["rules.created"]);
  });
  it.each(["succeeded", "failed_final"] as const)("只对旧版已结算的 %s 重放首次快照", async (status) => {
    const ctx = await seedTenant();
    const projectId = await seedProject(ctx);
    const opts = mkOpts();
    const base = mkCmd(projectId, 1, "开篇");
    const nested = { nested: { ["__proto__"]: "嵌套键旧版也保留" } };
    const full = {
      ...base,
      writingConstraints: { ...nested, ["__proto__"]: "写作" },
      hookDesign: { ...nested, ["__proto__"]: "伏笔" }
    };
    // 直接使用 #194 之前的 wire 解析器生成首次写入的命令。
    const oldRecord = z.record(z.string(), z.unknown());
    const legacy = {
      ...base,
      writingConstraints: oldRecord.parse(full.writingConstraints),
      hookDesign: oldRecord.parse(full.hookDesign)
    };
    if (status === "failed_final") await service.createRule(ctx, mkReq(), base, mkOpts());
    const first = service.createRule(ctx, mkReq(), legacy, opts);
    if (status === "succeeded") await first;
    else await expect(first).rejects.toMatchObject({ code: "rule.chapter_conflict" });
    const original = await service.createRule(ctx, mkReq(), legacy, opts);
    expect(original.replayed).toBe(true);

    // 相同的旧形 hash 也可能来自新版真的没有该键的请求，必须先拒绝。
    await expect(service.createRule(ctx, mkReq(), full, opts)).rejects.toMatchObject({
      code: "request.idempotency_conflict"
    });
    await client.system`update idempotency_keys set created_at = '2000-01-01', updated_at = '2000-01-01'
      where tenant_id = ${ctx.tenantId} and idempotency_key = ${opts.idempotencyKey}`;
    await expect(service.createRule(ctx, mkReq(), full, opts)).resolves.toEqual(original);
    for (const changed of [
      { ...full, detailedOutline: "不同正文" },
      { ...full, writingConstraints: { ...full.writingConstraints, nested: { ["__proto__"]: "不同值" } } }
    ]) {
      await expect(service.createRule(ctx, mkReq(), changed, opts)).rejects.toMatchObject({
        code: "request.idempotency_conflict"
      });
    }
    expect((await service.listRules(ctx, projectId, { limit: 10 })).items).toHaveLength(1);
    // 无可重放快照的旧行也不能将有损匹配作为再次执行业务的授权。
    await client.system`update idempotency_keys set status = 'failed_retryable', response_status = 500, response_body = null
      where tenant_id = ${ctx.tenantId} and idempotency_key = ${opts.idempotencyKey}`;
    await expect(service.createRule(ctx, mkReq(), full, opts)).rejects.toMatchObject({
      code: "request.idempotency_conflict"
    });
  });
  it("特殊 JSON 键经入站、真实 PG、出站与幂等快照无损往返", async () => {
    const ctx = await seedTenant();
    const projectId = await seedProject(ctx);
    const special = { ["__proto__"]: { sentinel: "rule" }, constructor: "value" };
    const request = RuleCreateRequestSchema.parse({
      chapter_number: 1,
      detailed_outline: "",
      writing_constraints: special,
      hook_design: special
    });
    const command: CreateRuleCommand = {
      projectId,
      chapterNumber: request.chapter_number,
      detailedOutline: request.detailed_outline,
      writingConstraints: request.writing_constraints,
      hookDesign: request.hook_design
    };
    const options = mkOpts();
    const created = await service.createRule(ctx, mkReq(), command, options);
    if (created.replayed) throw new Error("应首次执行");
    const stored = (await service.listRules(ctx, projectId, { limit: 10 })).items[0];
    if (stored === undefined) throw new Error("应读回刚创建的规则");
    const wire = ruleRecordToResource(stored);
    const replay = await service.createRule(ctx, mkReq(), command, options);
    if (!replay.replayed) throw new Error("相同幂等意图应重放");
    const replayWire = RuleResourceSchema.parse(replay.responseBody);
    for (const object of [
      stored.writingConstraints,
      stored.hookDesign,
      wire.writing_constraints,
      wire.hook_design,
      replayWire.writing_constraints,
      replayWire.hook_design
    ]) {
      expect(Object.hasOwn(object, "__proto__")).toBe(true);
      expect(object["__proto__"]).toEqual({ sentinel: "rule" });
      expect(object.constructor).toBe("value");
    }

    const changed = { ["__proto__"]: { sentinel: "different" }, constructor: "value" };
    await expect(
      service.createRule(ctx, mkReq(), { ...command, writingConstraints: changed }, options)
    ).rejects.toMatchObject({ code: "request.idempotency_conflict" });
    expect((await service.listRules(ctx, projectId, { limit: 10 })).items).toHaveLength(1);
  });

  it("createRule：缺省卷解析为真实默认卷，同 key 用显式 null replay 不重复写行/事件", async () => {
    const ctx = await seedTenant();
    const projectId = await seedProject(ctx);
    const command = mkCmd(projectId, 1, "开篇遭遇追杀");
    const opts = mkOpts();

    const first = await service.createRule(ctx, mkReq(), command, opts);
    if (first.replayed) throw new Error("应首次执行");
    expect(first.result).toMatchObject({
      tenantId: ctx.tenantId,
      projectId,
      volumeId: defaultVolumeId(projectId),
      chapterNumber: 1,
      detailedOutline: "开篇遭遇追杀",
      writingConstraints: command.writingConstraints,
      hookDesign: command.hookDesign,
      revision: 1,
      deletedAt: null
    });

    const replay = await service.createRule(ctx, mkReq(), { ...command, volumeId: null }, opts);
    expect(replay).toEqual({
      replayed: true,
      responseStatus: 201,
      responseBody: toRuleSnapshot(first.result)
    });
    expect((await service.listRules(ctx, projectId, { limit: 50 })).items).toHaveLength(1);

    const events = await ruleEvents(ctx, first.result.id);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      kind: "rules.created",
      kindVersion: 1,
      entityRef: { kind: "rule", id: first.result.id },
      payload: {
        rule_id: first.result.id,
        project_id: projectId,
        volume_id: defaultVolumeId(projectId),
        chapter_number: 1,
        detailed_outline: command.detailedOutline,
        writing_constraints: command.writingConstraints,
        hook_design: command.hookDesign,
        revision: 1
      }
    });
  });

  it("createRule：null 同样走默认卷，显式卷原样落库，跨项目卷 → volume.not_found", async () => {
    const ctx = await seedTenant();
    const projectId = await seedProject(ctx);
    const explicitVolumeId = await seedVolume(ctx, projectId, 2);
    const otherProjectId = await seedProject(ctx);

    const withNull = await service.createRule(
      ctx,
      mkReq(),
      { ...mkCmd(projectId, 1, "默认卷"), volumeId: null },
      mkOpts()
    );
    const explicit = await service.createRule(
      ctx,
      mkReq(),
      { ...mkCmd(projectId, 2, "第二卷"), volumeId: explicitVolumeId },
      mkOpts()
    );
    if (withNull.replayed || explicit.replayed) throw new Error("均应首次执行");
    expect(withNull.result.volumeId).toBe(defaultVolumeId(projectId));
    expect(explicit.result.volumeId).toBe(explicitVolumeId);

    const foreignVolumeId = defaultVolumeId(otherProjectId);
    await expect(
      service.createRule(
        ctx,
        mkReq(),
        { ...mkCmd(projectId, 3, "错卷"), volumeId: foreignVolumeId },
        mkOpts()
      )
    ).rejects.toMatchObject({
      code: "volume.not_found",
      httpStatus: 404,
      params: { project_id: projectId, volume_id: foreignVolumeId }
    });
  });

  it("createRule：父项目不存在/跨租户 → project.not_found", async () => {
    const ctxA = await seedTenant();
    const ctxB = await seedTenant();
    const projectA = await seedProject(ctxA);

    await expect(
      service.createRule(ctxB, mkReq(), mkCmd(projectA, 1, "跨租户"), mkOpts())
    ).rejects.toMatchObject({ code: "project.not_found", httpStatus: 404 });
    await expect(
      service.createRule(ctxA, mkReq(), mkCmd(createUuidV7(), 1, "不存在"), mkOpts())
    ).rejects.toMatchObject({ code: "project.not_found", httpStatus: 404 });
  });

  it("同项目同章 duplicate → rule.chapter_conflict(final)，同 key 重放冻结原 409", async () => {
    const ctx = await seedTenant();
    const projectId = await seedProject(ctx);
    const original = await service.createRule(ctx, mkReq(), mkCmd(projectId, 7, "原细纲"), mkOpts());
    if (original.replayed) throw new Error("意外重放");
    const duplicate = mkCmd(projectId, 7, "重复细纲");
    const opts = mkOpts();

    await expect(service.createRule(ctx, mkReq(), duplicate, opts)).rejects.toMatchObject({
      code: "rule.chapter_conflict",
      httpStatus: 409,
      params: { project_id: projectId, chapter_number: 7, volume_id: original.result.volumeId }
    });
    const replay = await service.createRule(ctx, mkReq(), duplicate, opts);
    expect(replay).toEqual({
      replayed: true,
      responseStatus: 409,
      responseBody: {
        error_code: "rule.chapter_conflict",
        params: { project_id: projectId, chapter_number: 7, volume_id: original.result.volumeId }
      }
    });
    expect((await service.listRules(ctx, projectId, { limit: 50 })).items).toHaveLength(1);
  });

  it("listRules：章号升序 keyset 无漏项，并支持 chapter/volume 过滤与父项目可见性", async () => {
    const ctxA = await seedTenant();
    const ctxB = await seedTenant();
    const projectId = await seedProject(ctxA);
    const secondVolumeId = await seedVolume(ctxA, projectId, 2);
    for (const chapterNumber of [3, 1]) {
      await service.createRule(
        ctxA,
        mkReq(),
        mkCmd(projectId, chapterNumber, `细纲${String(chapterNumber)}`),
        mkOpts()
      );
    }
    await service.createRule(
      ctxA,
      mkReq(),
      { ...mkCmd(projectId, 2, "细纲2"), volumeId: secondVolumeId },
      mkOpts()
    );

    const first = await service.listRules(ctxA, projectId, { limit: 2 });
    expect(first.items.map((rule) => rule.chapterNumber)).toEqual([1, 2]);
    if (first.nextCursor === null) throw new Error("应有第二页游标");
    const second = await service.listRules(ctxA, projectId, { limit: 2, cursor: first.nextCursor });
    expect(second.items.map((rule) => rule.chapterNumber)).toEqual([3]);
    expect(second.nextCursor).toBeNull();

    const byChapter = await service.listRules(ctxA, projectId, { limit: 50, chapterNumber: 2 });
    expect(byChapter.items.map((rule) => rule.chapterNumber)).toEqual([2]);
    const byVolume = await service.listRules(ctxA, projectId, {
      limit: 50,
      volumeId: secondVolumeId
    });
    expect(byVolume.items.map((rule) => rule.chapterNumber)).toEqual([2]);

    await expect(service.listRules(ctxB, projectId, { limit: 50 })).rejects.toMatchObject({
      code: "project.not_found",
      httpStatus: 404
    });
    const malformed = Buffer.from("not-json{", "utf8").toString("base64url");
    await expect(service.listRules(ctxA, projectId, { limit: 50, cursor: malformed })).rejects.toMatchObject({
      code: "request.invalid_cursor",
      httpStatus: 400
    });
  });

  it("patchRule：CAS 更新并 append 事件；同值 no-op；旧 revision 返回冻结 current", async () => {
    const ctx = await seedTenant();
    const projectId = await seedProject(ctx);
    const created = await service.createRule(ctx, mkReq(), mkCmd(projectId, 1, "旧细纲"), mkOpts());
    if (created.replayed) throw new Error("应首次执行");

    const updated = await service.patchRule(ctx, mkReq(), {
      ruleId: created.result.id,
      revision: 1,
      detailedOutline: "新细纲",
      hookDesign: { ending: "reveal" }
    });
    expect(updated).toMatchObject({
      id: created.result.id,
      detailedOutline: "新细纲",
      hookDesign: { ending: "reveal" },
      revision: 2
    });
    const updatedAt = updated.updatedAt.getTime();

    const revisionOnly = await service.patchRule(ctx, mkReq(), {
      ruleId: updated.id,
      revision: 2
    });
    expect(revisionOnly.revision).toBe(2);
    expect(revisionOnly.updatedAt.getTime()).toBe(updatedAt);

    const noOp = await service.patchRule(ctx, mkReq(), {
      ruleId: updated.id,
      revision: 2,
      detailedOutline: "新细纲",
      writingConstraints: { banned: ["ooc"], pov: "limited" },
      hookDesign: { ending: "reveal" }
    });
    expect(noOp.revision).toBe(2);
    expect(noOp.updatedAt.getTime()).toBe(updatedAt);

    const events = await ruleEvents(ctx, updated.id);
    expect(events.map((event) => event.kind)).toEqual(["rules.updated", "rules.created"]);
    expect(events[0]).toMatchObject({
      payload: {
        rule_id: updated.id,
        before_revision: 1,
        after_revision: 2,
        fields_changed: ["detailed_outline", "hook_design"]
      }
    });

    let conflict: unknown;
    try {
      await service.patchRule(ctx, mkReq(), {
        ruleId: updated.id,
        revision: 1,
        detailedOutline: "过期修改"
      });
    } catch (error) {
      conflict = error;
    }
    expect(conflict).toBeInstanceOf(ConflictDomainError);
    expect(conflict).toMatchObject({
      code: "rule.revision_conflict",
      httpStatus: 409,
      params: { rule_id: updated.id, expected_revision: 1, actual_revision: 2 },
      current: toRuleSnapshot(updated)
    });
  });

  it("patchRule：JSONB 规范化后相同的 -0/0 是 no-op，不误报 revision_conflict", async () => {
    const ctx = await seedTenant();
    const projectId = await seedProject(ctx);
    const command: CreateRuleCommand = {
      ...mkCmd(projectId, 1, "数值规范化"),
      writingConstraints: { weight: 0, nested: { bias: 0 } }
    };
    const created = await service.createRule(ctx, mkReq(), command, mkOpts());
    if (created.replayed) throw new Error("应首次执行");
    const updatedAt = created.result.updatedAt.getTime();

    const noOp = await service.patchRule(ctx, mkReq(), {
      ruleId: created.result.id,
      revision: 1,
      writingConstraints: { nested: { bias: -0 }, weight: -0 }
    });

    expect(noOp.revision).toBe(1);
    expect(noOp.updatedAt.getTime()).toBe(updatedAt);
    expect((await ruleEvents(ctx, noOp.id)).map((event) => event.kind)).toEqual(["rules.created"]);
  });

  it("patchRule：不存在、跨租户与软删父项目/父卷都统一为 rule.not_found", async () => {
    const ctxA = await seedTenant();
    const ctxB = await seedTenant();
    const projectId = await seedProject(ctxA);
    const created = await service.createRule(ctxA, mkReq(), mkCmd(projectId, 1, "细纲"), mkOpts());
    if (created.replayed) throw new Error("应首次执行");

    await expect(
      service.patchRule(ctxB, mkReq(), {
        ruleId: created.result.id,
        revision: 1,
        detailedOutline: "越权"
      })
    ).rejects.toMatchObject({
      code: "rule.not_found",
      httpStatus: 404,
      params: { rule_id: created.result.id }
    });
    const missingId = createUuidV7();
    await expect(
      service.patchRule(ctxA, mkReq(), { ruleId: missingId, revision: 1, detailedOutline: "不存在" })
    ).rejects.toMatchObject({
      code: "rule.not_found",
      httpStatus: 404,
      params: { rule_id: missingId }
    });

    const deletedProjectId = await seedProject(ctxA);
    const projectRule = await service.createRule(
      ctxA,
      mkReq(),
      mkCmd(deletedProjectId, 1, "父项目将软删"),
      mkOpts()
    );
    if (projectRule.replayed) throw new Error("应首次执行");
    await withTenantTransaction(ctxA, (db) => db.projects.softDeleteProject(deletedProjectId));
    await expect(
      service.patchRule(ctxA, mkReq(), {
        ruleId: projectRule.result.id,
        revision: 1,
        detailedOutline: "不可修改软删项目下规则"
      })
    ).rejects.toMatchObject({
      code: "rule.not_found",
      httpStatus: 404,
      params: { rule_id: projectRule.result.id }
    });

    const deletedVolumeProjectId = await seedProject(ctxA);
    const volumeRule = await service.createRule(
      ctxA,
      mkReq(),
      mkCmd(deletedVolumeProjectId, 1, "父卷将软删"),
      mkOpts()
    );
    if (volumeRule.replayed) throw new Error("应首次执行");
    await client.system`
      update volumes
      set deleted_at = now(), updated_at = now()
      where id = ${volumeRule.result.volumeId}
    `;
    await expect(
      service.patchRule(ctxA, mkReq(), {
        ruleId: volumeRule.result.id,
        revision: 1,
        detailedOutline: "不可修改软删卷下规则"
      })
    ).rejects.toMatchObject({
      code: "rule.not_found",
      httpStatus: 404,
      params: { rule_id: volumeRule.result.id }
    });
  });
});
