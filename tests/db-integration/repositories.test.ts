/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：使用真实 PostgreSQL 验证PostgreSQL 仓储实现的事务、权限与回归边界。
 */

/**
 * A.05-5 真 PG 集成矩阵：验证 A.05-1/-3/-4 的运行时行为（RLS 真隔离、append-only、advisory revision、
 * 表达式索引 upsert、幂等状态机、bootstrap）。需 docker PG + db:migrate + db:roles；用 `pnpm test:db` 跑。
 * 自隔离：每个用例用 createUuidV7 造全新 tenant/user/project，互不干扰，无需 truncate。
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import postgres from "postgres";

import {
  buildSystemDb,
  buildTenantDb,
  createDbClient,
  createPgTransactions,
  DraftRevisionConflictError,
  IdempotencyStateTransitionError,
  loadDbPoolConfigFromEnv
} from "@narrative-maestro/core";
import type {
  DbClient,
  ProjectInsert,
  UsageDelta,
  WithSystemTransaction,
  WithTenantTransaction
} from "@narrative-maestro/core";
import { createUuidV7 } from "@narrative-maestro/shared";
import { verifyTestAdmin } from "../../scripts/lib/test-database-target.ts";
import { roles } from "./test-roles.ts";

let client: DbClient;
let withTenantTransaction: WithTenantTransaction;
let withSystemTransaction: WithSystemTransaction;

beforeAll(async () => {
  // createDbClient 内含启动硬断言：app 池须 NOBYPASSRLS、system 池须 BYPASSRLS——不符这里就抛、整个套件红。
  client = await createDbClient(loadDbPoolConfigFromEnv(process.env));
  const tx = createPgTransactions({ client, buildTenantDb, buildSystemDb });
  withTenantTransaction = tx.withTenantTransaction;
  withSystemTransaction = tx.withSystemTransaction;
});

afterAll(async () => {
  await client.close();
});

// 造一个 user（裸 SQL，无 user repo）+ tenant（走 tenant repo，顺带测 bootstrap 写入）。
async function seedTenant(): Promise<{ userId: string; tenantId: string }> {
  const userId = createUuidV7();
  const tenantId = createUuidV7();
  await client.system`insert into users (id, email) values (${userId}, ${`${userId}@test.local`})`;
  await withSystemTransaction(async (sys) => {
    await sys.tenants.insertTenantWithOwner({
      id: tenantId,
      name: `t-${tenantId.slice(0, 8)}`,
      ownerUserId: userId
    });
  });
  return { userId, tenantId };
}

function makeProjectInsert(tenantId: string): ProjectInsert {
  const id = createUuidV7();
  return {
    id,
    tenantId,
    title: "测试项目",
    templateId: "xuanhuan",
    guidanceLevel: "balanced",
    autoAdvance: false,
    monthlyCostLimitMicrounits: 30_000_000,
    gitRepoPath: `repos/${id}`
  };
}

async function insertProjectWithDefaultVolume(
  ctx: Readonly<{ tenantId: string; userId: string }>,
  insert: ProjectInsert
): Promise<string> {
  const volumeId = createUuidV7();
  await withTenantTransaction(ctx, async (db) => {
    await db.projects.insertProject(insert);
    await db.volumes.insertVolume({
      id: volumeId,
      tenantId: ctx.tenantId,
      projectId: insert.id,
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
  return volumeId;
}

function pgConstraintName(error: unknown): string | undefined {
  if (typeof error !== "object" || error === null) return undefined;
  const candidate = error as { constraint_name?: unknown; cause?: unknown };
  if (typeof candidate.constraint_name === "string") return candidate.constraint_name;
  return pgConstraintName(candidate.cause);
}

describe("A.05-5 RLS 与跨租户隔离", () => {
  it("withTenantTransaction 内可插入并读回本租户项目", async () => {
    const { userId, tenantId } = await seedTenant();
    const insert = makeProjectInsert(tenantId);
    const created = await withTenantTransaction({ tenantId, userId }, (db) =>
      db.projects.insertProject(insert)
    );
    expect(created.id).toBe(insert.id);
    const found = await withTenantTransaction({ tenantId, userId }, (db) =>
      db.projects.findProjectById(insert.id)
    );
    expect(found?.id).toBe(insert.id);
  });

  it("跨租户裸 ID 读项目返回 null（RLS 隔离）", async () => {
    const a = await seedTenant();
    const b = await seedTenant();
    const insert = makeProjectInsert(a.tenantId);
    await withTenantTransaction({ tenantId: a.tenantId, userId: a.userId }, (db) =>
      db.projects.insertProject(insert)
    );
    const fromB = await withTenantTransaction({ tenantId: b.tenantId, userId: b.userId }, (db) =>
      db.projects.findProjectById(insert.id)
    );
    expect(fromB).toBeNull();
  });

  it("插入他租户 tenant_id 被 RLS WITH CHECK 拒绝", async () => {
    const a = await seedTenant();
    const b = await seedTenant();
    const bad = { ...makeProjectInsert(a.tenantId), tenantId: b.tenantId };
    await expect(
      withTenantTransaction({ tenantId: a.tenantId, userId: a.userId }, (db) =>
        db.projects.insertProject(bad)
      )
    ).rejects.toThrow();
  });

  it("Volume/Rule 按裸 ID 跨租户读取均返回 null（新表 FORCE RLS）", async () => {
    const a = await seedTenant();
    const b = await seedTenant();
    const project = makeProjectInsert(a.tenantId);
    const volumeId = await insertProjectWithDefaultVolume(a, project);
    const ruleId = createUuidV7();
    await withTenantTransaction(a, (db) =>
      db.rules.insertRule({
        id: ruleId,
        tenantId: a.tenantId,
        projectId: project.id,
        volumeId,
        chapterNumber: 1,
        detailedOutline: "第一章细纲",
        writingConstraints: {},
        hookDesign: {}
      })
    );

    const visibleVolume = await withTenantTransaction(a, (db) => db.volumes.findActiveById(volumeId));
    expect(visibleVolume?.chapterRange).toBe("[1,100001)");

    const invisible = await withTenantTransaction(b, async (db) => ({
      volume: await db.volumes.findActiveById(volumeId),
      rule: await db.rules.findRuleById(ruleId)
    }));
    expect(invisible).toEqual({ volume: null, rule: null });
  });

  it("同租户跨项目复用 volume_id 插 Chapter/Rule 均被复合归属 FK 拒绝", async () => {
    const ctx = await seedTenant();
    const projectA = { ...makeProjectInsert(ctx.tenantId), title: "项目 A" };
    const projectB = { ...makeProjectInsert(ctx.tenantId), title: "项目 B" };
    const volumeAId = await insertProjectWithDefaultVolume(ctx, projectA);
    await withTenantTransaction(ctx, (db) => db.projects.insertProject(projectB));

    let chapterError: unknown;
    try {
      await withTenantTransaction(ctx, (db) =>
        db.chapters.insertChapter({
          id: createUuidV7(),
          tenantId: ctx.tenantId,
          projectId: projectB.id,
          volumeId: volumeAId,
          chapterNumber: 1,
          title: "错误卷章节"
        })
      );
    } catch (error) {
      chapterError = error;
    }
    expect(pgConstraintName(chapterError)).toBe("chapters_volume_owner_fk");

    let ruleError: unknown;
    try {
      await withTenantTransaction(ctx, (db) =>
        db.rules.insertRule({
          id: createUuidV7(),
          tenantId: ctx.tenantId,
          projectId: projectB.id,
          volumeId: volumeAId,
          chapterNumber: 1,
          detailedOutline: "错误卷规则",
          writingConstraints: {},
          hookDesign: {}
        })
      );
    } catch (error) {
      ruleError = error;
    }
    expect(pgConstraintName(ruleError)).toBe("rules_volume_owner_fk");
  });

  it("业务池角色 NOBYPASSRLS、系统池 BYPASSRLS（运行时复核启动断言）", async () => {
    const appRole = await client.app<{ rolsuper: boolean; rolbypassrls: boolean }[]>`
      select rolsuper, rolbypassrls from pg_roles where rolname = current_user
    `;
    expect(appRole[0]).toMatchObject({ rolsuper: false, rolbypassrls: false });
    const sysRole = await client.system<{ rolsuper: boolean; rolbypassrls: boolean }[]>`
      select rolsuper, rolbypassrls from pg_roles where rolname = current_user
    `;
    expect(sysRole[0]).toMatchObject({ rolsuper: false, rolbypassrls: true });
  });
});

describe("A.05-5 Repository 运行时行为", () => {
  it("llm_usage_events UPDATE 被 append-only 触发器拒绝", async () => {
    const { userId, tenantId } = await seedTenant();
    const event = await withTenantTransaction({ tenantId, userId }, (db) =>
      db.usage.appendUsageEvent({
        tenantId,
        userId,
        projectId: null,
        chapterId: null,
        callId: createUuidV7(),
        taskId: createUuidV7(),
        taskKind: "writer_chapter_draft",
        provider: "deepseek",
        modelRequested: "deepseek-chat",
        modelUsed: "deepseek-chat",
        status: "succeeded",
        isByok: false,
        inputTokens: 10,
        outputTokens: 5,
        cacheHitTokens: 0,
        cacheCreationTokens: 0,
        costMicrounits: 15,
        currency: "CNY",
        traceId: createUuidV7(),
        errorCode: null,
        periodMonth: "2026-06-01"
      })
    );
    // 系统池有 UPDATE 授权，但触发器仍拒——证明 append-only 是绝对约束（双兜底中的触发器这一层）。
    await expect(
      client.system`update llm_usage_events set input_tokens = 999 where id = ${event.id}`
    ).rejects.toThrow(/append-only/i);
  });

  // append-only 守护必须覆盖全部三张「永不删除」表：event_store（事件审计真相源）/ chapter_versions（版本台账）
  // 而非仅 llm_usage_events——system_role(BYPASSRLS) 有全量 DML 授权，唯一拦它的是触发器。
  it("event_store / chapter_versions 的 UPDATE/DELETE 被 append-only 触发器拒（系统池亦然）", async () => {
    const { userId, tenantId } = await seedTenant();
    const insert = makeProjectInsert(tenantId);
    const volumeId = await insertProjectWithDefaultVolume({ tenantId, userId }, insert);

    // event_store：tenant 池 append 一条，再用系统池试图改 / 删。
    const evt = await withTenantTransaction({ tenantId, userId }, (db) =>
      db.eventStore.append({
        tenantId,
        projectId: insert.id,
        kind: "project.created",
        actorType: "system",
        entityRef: { kind: "project", id: insert.id },
        payload: {}
      })
    );
    await expect(
      client.system`update event_store set kind = 'tampered' where event_id = ${evt.eventId}`
    ).rejects.toThrow(/append-only/i);
    await expect(client.system`delete from event_store where event_id = ${evt.eventId}`).rejects.toThrow(
      /append-only/i
    );

    // chapter_versions：无 repo，系统池直接插一行合法版本，再试图改 / 删。
    const chapterId = createUuidV7();
    await withTenantTransaction({ tenantId, userId }, (db) =>
      db.chapters.insertChapter({
        id: chapterId,
        tenantId,
        projectId: insert.id,
        volumeId,
        chapterNumber: 1,
        title: "第一章"
      })
    );
    const versionId = createUuidV7();
    await client.system`
      insert into chapter_versions (id, tenant_id, project_id, chapter_id, git_ref, source, created_by_user_id)
      values (${versionId}, ${tenantId}, ${insert.id}, ${chapterId}, ${"a".repeat(40)}, 'author', ${userId})
    `;
    await expect(
      client.system`update chapter_versions set note = 'tampered' where id = ${versionId}`
    ).rejects.toThrow(/append-only/i);
    await expect(client.system`delete from chapter_versions where id = ${versionId}`).rejects.toThrow(
      /append-only/i
    );
  });

  // #28 治本证据：chapter_versions.source 的 DB CHECK（migration 0002）拒绝越界值。写侧 TS 已限
  // ChapterVersionSource（writer|author|revert），但 DB 原为裸 text——手工 SQL / 未来迁移可写脏值，读侧
  // z.enum 会把它变成不透明 500。加 CHECK 后越界值**写入即被拒**（连 BYPASSRLS 系统池也逃不掉），读侧退化为纯冗余。
  it("chapter_versions.source 越界值被 DB CHECK 约束拒（migration 0002，#28）", async () => {
    const { userId, tenantId } = await seedTenant();
    const insert = makeProjectInsert(tenantId);
    const volumeId = await insertProjectWithDefaultVolume({ tenantId, userId }, insert);
    const chapterId = createUuidV7();
    await withTenantTransaction({ tenantId, userId }, (db) =>
      db.chapters.insertChapter({
        id: chapterId,
        tenantId,
        projectId: insert.id,
        volumeId,
        chapterNumber: 1,
        title: "第一章"
      })
    );
    // 'commit' 不在 (writer|author|revert) 集合内 → CHECK 违规，插入即失败（系统池亦无法绕过）。
    await expect(
      client.system`
        insert into chapter_versions (id, tenant_id, project_id, chapter_id, git_ref, source, created_by_user_id)
        values (${createUuidV7()}, ${tenantId}, ${insert.id}, ${chapterId}, ${"b".repeat(40)}, 'commit', ${userId})
      `
    ).rejects.toThrow(/chapter_versions_source_check/i);
    // 合法值仍可插入（约束不误伤正常写路径）。
    const validVersionId = createUuidV7();
    await client.system`
      insert into chapter_versions (id, tenant_id, project_id, chapter_id, git_ref, source, created_by_user_id)
      values (${validVersionId}, ${tenantId}, ${insert.id}, ${chapterId}, ${"c".repeat(40)}, 'author', ${userId})
    `;
    const validRows = await client.system<{ source: string }[]>`
      select source from chapter_versions where id = ${validVersionId}
    `;
    expect(validRows).toEqual([{ source: "author" }]);
  });

  it("eventstore 同 stream 连续 append 分配递增 revision（advisory lock + MAX+1）", async () => {
    const { userId, tenantId } = await seedTenant();
    const insert = makeProjectInsert(tenantId);
    await withTenantTransaction({ tenantId, userId }, (db) => db.projects.insertProject(insert));
    const entityRef = { kind: "project", id: insert.id };
    const revs = await withTenantTransaction({ tenantId, userId }, async (db) => {
      const e1 = await db.eventStore.append({
        tenantId,
        projectId: insert.id,
        kind: "project.created",
        actorType: "system",
        entityRef,
        payload: {}
      });
      const e2 = await db.eventStore.append({
        tenantId,
        projectId: insert.id,
        kind: "project.updated",
        actorType: "system",
        entityRef,
        payload: {}
      });
      const e3 = await db.eventStore.append({
        tenantId,
        projectId: insert.id,
        kind: "project.updated",
        actorType: "system",
        entityRef,
        payload: {}
      });
      return [e1.streamRevision, e2.streamRevision, e3.streamRevision];
    });
    expect(revs).toEqual([1, 2, 3]);
  });

  it("upsertMonthlyBucket 同 key 二次累加（coalesce 表达式索引 upsert）", async () => {
    const { userId, tenantId } = await seedTenant();
    const delta: UsageDelta = {
      tenantId,
      userId,
      projectId: null,
      scope: "user",
      periodMonth: "2026-06-01",
      inputTokens: 100,
      outputTokens: 50,
      cacheHitTokens: 0,
      cacheCreationTokens: 0,
      costMicrounits: 150,
      currency: "CNY"
    };
    const first = await withTenantTransaction({ tenantId, userId }, (db) =>
      db.usage.upsertMonthlyBucket(delta)
    );
    expect(first.inputTokensConsumed).toBe(100);
    const second = await withTenantTransaction({ tenantId, userId }, (db) =>
      db.usage.upsertMonthlyBucket(delta)
    );
    expect(second.inputTokensConsumed).toBe(200);
    expect(second.costConsumedMicrounits).toBe(300);
  });

  it("幂等状态机：started → in_progress → conflict → replay_success", async () => {
    const { userId, tenantId } = await seedTenant();
    const key = `project.create:${createUuidV7()}`;
    const base = {
      tenantId,
      userId,
      operationType: "project.create" as const,
      idempotencyKey: key,
      expiresAt: new Date(Date.now() + 15 * 60 * 1000)
    };
    const hashX = "a".repeat(64);

    const r1 = await withTenantTransaction({ tenantId, userId }, (db) =>
      db.idempotency.begin({ ...base, requestHash: hashX })
    );
    expect(r1.kind).toBe("started");

    const r2 = await withTenantTransaction({ tenantId, userId }, (db) =>
      db.idempotency.begin({ ...base, requestHash: hashX })
    );
    expect(r2.kind).toBe("in_progress");

    const r3 = await withTenantTransaction({ tenantId, userId }, (db) =>
      db.idempotency.begin({ ...base, requestHash: "b".repeat(64) })
    );
    expect(r3.kind).toBe("conflict");

    if (r1.kind !== "started") throw new Error("r1 应为 started");
    await withTenantTransaction({ tenantId, userId }, (db) =>
      db.idempotency.markSucceeded({ id: r1.record.id, responseStatus: 201, responseBody: { ok: true } })
    );

    const r4 = await withTenantTransaction({ tenantId, userId }, (db) =>
      db.idempotency.begin({ ...base, requestHash: hashX })
    );
    expect(r4.kind).toBe("replay_success");
    if (r4.kind === "replay_success") {
      expect(r4.responseStatus).toBe(201);
    }
  });

  it("#94 succeeded 终态不可被迟到失败/成功覆盖，失败 CAS 返回原成功快照", async () => {
    const { userId, tenantId } = await seedTenant();
    const ctx = { tenantId, userId };
    const key = `project.create:${createUuidV7()}`;
    const begun = await withTenantTransaction(ctx, (db) =>
      db.idempotency.begin({
        tenantId,
        userId,
        operationType: "project.create",
        idempotencyKey: key,
        requestHash: "9".repeat(64),
        expiresAt: new Date(Date.now() + 60_000)
      })
    );
    if (begun.kind !== "started") throw new Error("fixture 应 started");
    await withTenantTransaction(ctx, (db) =>
      db.idempotency.markSucceeded({
        id: begun.record.id,
        responseStatus: 201,
        responseBody: { id: "committed" }
      })
    );

    const lateFailure = await withTenantTransaction(ctx, (db) =>
      db.idempotency.markFailedRetryable({
        id: begun.record.id,
        responseStatus: 500,
        responseBody: { error_code: "system.unknown", params: {} },
        errorCode: "system.unknown"
      })
    );
    expect(lateFailure).toEqual({
      kind: "already_succeeded",
      responseStatus: 201,
      responseBody: { id: "committed" }
    });
    await expect(
      withTenantTransaction(ctx, (db) =>
        db.idempotency.markSucceeded({
          id: begun.record.id,
          responseStatus: 200,
          responseBody: { id: "late" }
        })
      )
    ).rejects.toBeInstanceOf(IdempotencyStateTransitionError);

    const replay = await withTenantTransaction(ctx, (db) =>
      db.idempotency.begin({
        tenantId,
        userId,
        operationType: "project.create",
        idempotencyKey: key,
        requestHash: "9".repeat(64),
        expiresAt: new Date(Date.now() + 60_000)
      })
    );
    expect(replay).toEqual({
      kind: "replay_success",
      responseStatus: 201,
      responseBody: { id: "committed" }
    });
  });

  it("#94 failed_final 终态不可被 retryable 回写或迟到成功覆盖", async () => {
    const { userId, tenantId } = await seedTenant();
    const ctx = { tenantId, userId };
    const begun = await withTenantTransaction(ctx, (db) =>
      db.idempotency.begin({
        tenantId,
        userId,
        operationType: "project.create",
        idempotencyKey: `project.create:${createUuidV7()}`,
        requestHash: "8".repeat(64),
        expiresAt: new Date(Date.now() + 60_000)
      })
    );
    if (begun.kind !== "started") throw new Error("fixture 应 started");
    const marked = await withTenantTransaction(ctx, (db) =>
      db.idempotency.markFailedFinal({
        id: begun.record.id,
        responseStatus: 409,
        responseBody: { error_code: "project.title_conflict", params: { title: "重复" } },
        errorCode: "project.title_conflict"
      })
    );
    expect(marked).toEqual({ kind: "marked" });

    const lateFailure = await withTenantTransaction(ctx, (db) =>
      db.idempotency.markFailedRetryable({
        id: begun.record.id,
        responseStatus: 500,
        responseBody: { error_code: "system.unknown", params: {} },
        errorCode: "system.unknown"
      })
    );
    expect(lateFailure).toEqual({
      kind: "already_failed_final",
      responseStatus: 409,
      responseBody: { error_code: "project.title_conflict", params: { title: "重复" } }
    });
    await expect(
      withTenantTransaction(ctx, (db) =>
        db.idempotency.markSucceeded({
          id: begun.record.id,
          responseStatus: 201,
          responseBody: { id: "late" }
        })
      )
    ).rejects.toBeInstanceOf(IdempotencyStateTransitionError);
  });

  it("findOwnerTenantByUser 返回 bootstrap 建的 tenant", async () => {
    const { userId, tenantId } = await seedTenant();
    const found = await withSystemTransaction((sys) => sys.tenants.findOwnerTenantByUser(userId));
    expect(found?.id).toBe(tenantId);
  });

  // 回归：eventstore list 必须用 stream_revision 定序，否则同事务多条同 stream 事件（同 created_at）
  // 靠随机 event_id 排序，回放因果序乱掉。
  it("eventstore list 按 stream_revision 定序回放（同事务同 created_at 也不乱序）", async () => {
    const { userId, tenantId } = await seedTenant();
    const insert = makeProjectInsert(tenantId);
    await withTenantTransaction({ tenantId, userId }, (db) => db.projects.insertProject(insert));
    const entityRef = { kind: "project", id: insert.id };
    // 同一事务连续 append 3 条同 stream 事件 → 三条共享同一 created_at（PG now() 取事务开始时刻）。
    await withTenantTransaction({ tenantId, userId }, async (db) => {
      await db.eventStore.append({
        tenantId,
        projectId: insert.id,
        kind: "project.created",
        actorType: "system",
        entityRef,
        payload: {}
      });
      await db.eventStore.append({
        tenantId,
        projectId: insert.id,
        kind: "project.updated",
        actorType: "system",
        entityRef,
        payload: {}
      });
      await db.eventStore.append({
        tenantId,
        projectId: insert.id,
        kind: "project.updated",
        actorType: "system",
        entityRef,
        payload: {}
      });
    });
    const events = await withTenantTransaction({ tenantId, userId }, (db) =>
      db.eventStore.list({ entityRef, limit: 10 })
    );
    // 前提：三条 created_at 完全相同（同事务），故唯一可靠的定序键只能是 stream_revision。
    expect(new Set(events.map((e) => e.createdAt.getTime())).size).toBe(1);
    // 必须按 stream_revision 降序确定返回，不依赖随机的 event_id（UUIDv7 低位随机）。
    expect(events.map((e) => e.streamRevision)).toEqual([3, 2, 1]);
  });

  it("#329 独立仓储：三项请求与持久来源逐一失配时拒绝，空引用与空正文分开", async () => {
    const ctx = await seedTenant();
    const insert = makeProjectInsert(ctx.tenantId);
    const volumeId = await insertProjectWithDefaultVolume(ctx, insert);
    const chapterId = createUuidV7();
    await withTenantTransaction(ctx, (db) =>
      db.chapters.insertChapter({
        id: chapterId,
        projectId: insert.id,
        tenantId: ctx.tenantId,
        volumeId,
        chapterNumber: 1,
        title: "草稿依据"
      })
    );
    const read = () => withTenantTransaction(ctx, (db) => db.chapters.findChapterById(chapterId));
    const basis = { chapterId, expectedRevision: 1, expectedDraftRevision: 1, expectedBaseGitRef: null };
    const input = { ...basis, draftSessionId: createUuidV7(), draftContentTemp: "" };
    const empty = await read();
    // 无稿时即使预期值全都命中，也不能直接登记版本或凭空清稿。
    expect(
      await withTenantTransaction(ctx, (db) =>
        db.chapters.publishGitRef({ ...basis, gitRef: "a".repeat(40) })
      )
    ).toBeNull();
    expect(
      await withTenantTransaction(ctx, (db) => db.chapters.clearPublishedDraftIfCurrent(basis))
    ).toBeNull();
    for (const mismatch of [
      { expectedRevision: 2 },
      { expectedDraftRevision: 2 },
      { expectedBaseGitRef: "abcdeff" }
    ]) {
      await expect(
        withTenantTransaction(ctx, (db) =>
          db.chapters.saveDraft({ ...input, ...mismatch, adoptCurrentBase: true })
        )
      ).rejects.toThrow(DraftRevisionConflictError);
      expect(await read()).toEqual(empty);
    }
    const first = await withTenantTransaction(ctx, (db) => db.chapters.saveDraft(input));
    expect(first).toMatchObject({ draftRevision: 2, draftBaseChapterRevision: 1, draftBaseGitRef: null });
    const update = { ...input, expectedDraftRevision: 2, draftContentTemp: "更新" };
    for (const [rev, ref] of [
      [null, null],
      [2, null],
      [1, "abcdef0"]
    ] as const) {
      await client.system`UPDATE chapters SET draft_base_chapter_revision=${rev},draft_base_git_ref=${ref} WHERE id=${chapterId}`;
      const before = await read();
      await expect(withTenantTransaction(ctx, (db) => db.chapters.saveDraft(update))).rejects.toThrow(
        DraftRevisionConflictError
      );
      expect(
        await withTenantTransaction(ctx, (db) =>
          db.chapters.publishGitRef({ ...update, gitRef: "b".repeat(40) })
        )
      ).toBeNull();
      expect(
        await withTenantTransaction(ctx, (db) => db.chapters.clearPublishedDraftIfCurrent(update))
      ).toBeNull();
      expect(await read()).toEqual(before);
    }
    expect(
      await withTenantTransaction(ctx, (db) => db.chapters.saveDraft({ ...update, adoptCurrentBase: true }))
    ).toMatchObject({
      draftRevision: 3,
      draftBaseChapterRevision: 1,
      draftBaseGitRef: null
    });
    expect(await read()).toMatchObject({
      draftContentTemp: "更新",
      draftRevision: 3,
      draftBaseChapterRevision: 1,
      draftBaseGitRef: null
    });
  });

  // 回归：publishGitRef 必须推进 draft_revision，使发布前抢读到旧 draft_revision 的在途 saveDraft 失效，
  // 否则在途自动保存会把发布前旧草稿写回 draft_content_temp（草稿"诈尸"）。
  it("publishGitRef 推进 draft_revision，使发布前在途 saveDraft 失效（防草稿诈尸）", async () => {
    const { userId, tenantId } = await seedTenant();
    const insert = makeProjectInsert(tenantId);
    const volumeId = await insertProjectWithDefaultVolume({ tenantId, userId }, insert);
    const chapterId = createUuidV7();
    await withTenantTransaction({ tenantId, userId }, (db) =>
      db.chapters.insertChapter({
        id: chapterId,
        tenantId,
        projectId: insert.id,
        volumeId,
        chapterNumber: 1,
        title: "第一章"
      })
    );
    // 存一次草稿：draft_revision 1 → 2。
    const saved = await withTenantTransaction({ tenantId, userId }, (db) =>
      db.chapters.saveDraft({
        chapterId,
        draftContentTemp: "草稿正文",
        expectedRevision: 1,
        expectedBaseGitRef: null,
        expectedDraftRevision: 1,
        draftSessionId: createUuidV7()
      })
    );
    expect(saved.draftRevision).toBe(2);
    // 发布：校验 draft_revision=2 通过，清空草稿并把 draft_revision 推到 3。
    const published = await withTenantTransaction({ tenantId, userId }, (db) =>
      db.chapters.publishGitRef({
        chapterId,
        gitRef: "a".repeat(40),
        expectedRevision: 1,
        expectedDraftRevision: 2,
        expectedBaseGitRef: null
      })
    );
    // 主行 revision 由 repository 内部自增（1→2），不再由 caller 传 newRevision。
    expect(published?.revision).toBe(2);
    expect(published?.draftRevision).toBe(3);
    expect(published?.draftContentTemp).toBeNull();
    // 关键断言：模拟发布前抢读到 draft_revision=2 的在途自动保存——必须冲突失败，不能把旧草稿写回。
    await expect(
      withTenantTransaction({ tenantId, userId }, (db) =>
        db.chapters.saveDraft({
          chapterId,
          draftContentTemp: "发布前旧草稿（不应被写回）",
          expectedRevision: 1,
          expectedBaseGitRef: null,
          expectedDraftRevision: 2,
          draftSessionId: createUuidV7()
        })
      )
    ).rejects.toThrow(DraftRevisionConflictError);
    // 复核：草稿内容未被诈尸写回，draft_revision 停在 3。
    const fresh = await withTenantTransaction({ tenantId, userId }, (db) =>
      db.chapters.findChapterById(chapterId)
    );
    expect(fresh?.draftContentTemp).toBeNull();
    expect(fresh?.draftRevision).toBe(3);
  });

  // 回归 #8：append 用自定义 streamId 的事件，list 须能按 streamId 直接查到（entityRef 派生名查不到它）。
  it("eventstore list 按 streamId 直接查（覆盖 append 自定义 streamId 的流）", async () => {
    const { userId, tenantId } = await seedTenant();
    const insert = makeProjectInsert(tenantId);
    await withTenantTransaction({ tenantId, userId }, (db) => db.projects.insertProject(insert));
    const customStream = `saga:${createUuidV7()}`;
    await withTenantTransaction({ tenantId, userId }, (db) =>
      db.eventStore.append({
        tenantId,
        projectId: insert.id,
        streamId: customStream,
        kind: "saga.started",
        actorType: "system",
        entityRef: { kind: "project", id: insert.id },
        payload: {}
      })
    );
    // 按 streamId 直接查 → 命中。
    const byStream = await withTenantTransaction({ tenantId, userId }, (db) =>
      db.eventStore.list({ streamId: customStream, limit: 10 })
    );
    expect(byStream).toHaveLength(1);
    expect(byStream[0]?.streamId).toBe(customStream);
    // 按 entityRef 派生流名（project:<id>）查 → 查不到自定义流（证明两口径不混）。
    const byEntity = await withTenantTransaction({ tenantId, userId }, (db) =>
      db.eventStore.list({ entityRef: { kind: "project", id: insert.id }, limit: 10 })
    );
    expect(byEntity).toHaveLength(0);
  });

  it("章节实体查询包含大小写不同的物理流，显式流查询与租户隔离仍精确", async () => {
    const a = await seedTenant();
    const b = await seedTenant();
    const projectA = makeProjectInsert(a.tenantId);
    const projectB = makeProjectInsert(b.tenantId);
    await withTenantTransaction(a, (db) => db.projects.insertProject(projectA));
    await withTenantTransaction(b, (db) => db.projects.insertProject(projectB));
    const chapterId = createUuidV7();
    const taskId = createUuidV7();
    const canonical = `chapter:${chapterId}`;
    const historical = `CHAPTER:${chapterId.toUpperCase()}`;
    const mixed = `Chapter:${chapterId}`;
    const entityRef = { kind: "chapter", id: chapterId };
    const rows = await withTenantTransaction(a, async (db) => {
      const append = (streamId: string, kind: string) =>
        db.eventStore.append({
          tenantId: a.tenantId,
          projectId: projectA.id,
          streamId,
          entityRef,
          kind,
          actorType: "system",
          payload: { task_id: taskId }
        });
      return {
        canonical: await append(canonical, "chapter.status_changed"),
        historical: await append(historical, "chapter.generated"),
        request: await append(historical, "review.auto_requested"),
        mixed: await append(mixed, "chapter.published"),
        custom: await append(`other:${chapterId}`, "chapter.custom"),
        other: await append(`chapter:${createUuidV7()}`, "chapter.other")
      };
    });
    await withTenantTransaction(b, (db) =>
      db.eventStore.append({
        tenantId: b.tenantId,
        projectId: projectB.id,
        streamId: historical,
        entityRef,
        kind: "chapter.other_tenant",
        actorType: "system",
        payload: {}
      })
    );

    const read = (filter: { streamId?: string; kind?: string; taskId?: string; limit: number }) =>
      withTenantTransaction(a, (db) =>
        db.eventStore.list({ ...filter, entityRef: { kind: "chapter", id: chapterId.toUpperCase() } })
      );
    const history = await read({ limit: 20 });
    expect(history.map((row) => row.eventId).toSorted()).toEqual(
      [rows.canonical.eventId, rows.historical.eventId, rows.request.eventId, rows.mixed.eventId].toSorted()
    );
    expect(history.findIndex((row) => row.eventId === rows.request.eventId)).toBeLessThan(
      history.findIndex((row) => row.eventId === rows.historical.eventId)
    );
    expect(await read({ kind: "chapter.generated", taskId, limit: 1 })).toMatchObject([
      { eventId: rows.historical.eventId }
    ]);
    expect((await read({ streamId: historical, limit: 20 })).map((row) => row.eventId)).toEqual([
      rows.request.eventId,
      rows.historical.eventId
    ]);
    expect(await withTenantTransaction(b, (db) => db.eventStore.list({ entityRef, limit: 20 }))).toHaveLength(
      1
    );
  });

  it("章节大小写查询在大量同租户事件下使用归一化流索引", async () => {
    const ctx = await seedTenant();
    const project = makeProjectInsert(ctx.tenantId);
    await withTenantTransaction(ctx, (db) => db.projects.insertProject(project));
    const chapterId = createUuidV7();
    const admin = postgres(process.env["DATABASE_URL"] ?? "", { max: 1, onnotice: () => undefined });
    const rollback = new Error("回滚索引计划夹具");
    const canonical =
      process.env["NM_DB_TEST_CANONICAL"] === "1" &&
      process.env["CI"] === "true" &&
      process.env["GITHUB_ACTIONS"] === "true";
    const runId = /^nm_test_app_([a-f0-9]{24})$/u.exec(roles.app)?.[1];
    const clusterId = process.env["NM_TEST_CLUSTER_ID"];
    try {
      await expect(
        admin.begin(async (tx) => {
          const user = process.env["POSTGRES_USER"] ?? "narrative";
          if (canonical) {
            await verifyTestAdmin(tx, { database: process.env["POSTGRES_DB"] ?? "narrative_maestro", user });
          } else {
            if (!runId || !clusterId) throw new Error("缺少专属测试库身份");
            await verifyTestAdmin(tx, {
              database: `nm_test_${runId}`,
              user,
              clusterId,
              marker: `narrative-maestro-test:${runId}`
            });
          }
          await tx`INSERT INTO event_store(event_id, tenant_id, project_id, stream_id, stream_revision, kind, payload)
            SELECT gen_random_uuid(), ${ctx.tenantId}, ${project.id}, 'chapter:' || gen_random_uuid(), 1,
                   'chapter.status_changed', '{}'::jsonb FROM generate_series(1, 8000)`;
          await tx`ANALYZE event_store`;
          const plan = async () => {
            await tx`set local role ${tx(roles.app)}`;
            await tx`select set_config('app.tenant_id', ${ctx.tenantId}, true)`;
            const result = await tx`EXPLAIN (ANALYZE, BUFFERS, COSTS OFF)
              SELECT event_id FROM event_store WHERE chapter_stream_key=${`chapter:${chapterId}`}
              ORDER BY created_at DESC, stream_revision DESC, event_id DESC LIMIT 200`;
            await tx`reset role`;
            return result.map((row) => String(row["QUERY PLAN"])).join("\n");
          };
          const indexed = await plan();
          expect(indexed).toContain("event_store_tenant_stream_ci_idx");
          expect(indexed).not.toMatch(/Rows Removed by Filter: [1-9]\d{3}/u);
          await tx`DROP INDEX event_store_tenant_stream_ci_idx`;
          await tx`ANALYZE event_store`;
          expect(await plan()).toMatch(/Rows Removed by Filter: [1-9]\d{3}/u);
          throw rollback;
        })
      ).rejects.toBe(rollback);
    } finally {
      await admin.end();
    }
  });

  // 回归 #10：entity_ref 畸形（缺 id）的行被读取时，toEventStoreRecord 须抛错，而非返回 id=undefined 的"合法"记录。
  it("toEventStoreRecord 校验 entity_ref 形状：畸形 jsonb 读取时抛错", async () => {
    const { userId, tenantId } = await seedTenant();
    const insert = makeProjectInsert(tenantId);
    await withTenantTransaction({ tenantId, userId }, (db) => db.projects.insertProject(insert));
    // 系统池裸 SQL 插一行 entity_ref 缺 id 的畸形事件（绕过 repo 写入路径）。
    const streamId = `project:${insert.id}`;
    await client.system`
      insert into event_store
        (event_id, tenant_id, project_id, stream_id, stream_revision, kind, actor_type, entity_ref, payload)
      values
        (${createUuidV7()}, ${tenantId}, ${insert.id}, ${streamId}, 1, 'x', 'system',
         ${JSON.stringify({ kind: "project" })}::jsonb, '{}'::jsonb)
    `;
    await expect(
      withTenantTransaction({ tenantId, userId }, (db) => db.eventStore.list({ streamId, limit: 10 }))
    ).rejects.toThrow(/entity_ref/);
  });

  // 回归 #7：llm_usage_events.tenant_id 改 RESTRICT 后，有流水的 tenant 删除被 FK 干净挡住，
  // 而非 CASCADE 触发删流水 → 撞 append-only 触发器的误导性报错。
  it("有 llm_usage_events 的 tenant 删除被 FK RESTRICT 拒（非 append-only 误导）", async () => {
    const { userId, tenantId } = await seedTenant();
    await withTenantTransaction({ tenantId, userId }, (db) =>
      db.usage.appendUsageEvent({
        tenantId,
        userId,
        projectId: null,
        chapterId: null,
        callId: createUuidV7(),
        taskId: createUuidV7(),
        taskKind: "writer_chapter_draft",
        provider: "deepseek",
        modelRequested: "deepseek-chat",
        modelUsed: "deepseek-chat",
        status: "succeeded",
        isByok: false,
        inputTokens: 10,
        outputTokens: 5,
        cacheHitTokens: 0,
        cacheCreationTokens: 0,
        costMicrounits: 15,
        currency: "CNY",
        traceId: createUuidV7(),
        errorCode: null,
        periodMonth: "2026-06-01"
      })
    );
    // RESTRICT：删 tenant 被有引用的流水挡住，报 FK 违反（而非 CASCADE→触发器的 append-only 错）。
    await expect(client.system`delete from tenants where id = ${tenantId}`).rejects.toThrow(
      /foreign key|still referenced/i
    );
  });

  // 回归 #14：reclaim 改按主键更新后，failed_retryable + 同 hash 再 begin 须重入 started 且复用同一行。
  it("幂等 reclaim：failed_retryable + 同 hash 再 begin → 重入 started（按 PK 更新同一行）", async () => {
    const { userId, tenantId } = await seedTenant();
    const key = `project.create:${createUuidV7()}`;
    const base = {
      tenantId,
      userId,
      operationType: "project.create" as const,
      idempotencyKey: key,
      expiresAt: new Date(Date.now() + 15 * 60 * 1000)
    };
    const hash = "c".repeat(64);
    const r1 = await withTenantTransaction({ tenantId, userId }, (db) =>
      db.idempotency.begin({ ...base, requestHash: hash })
    );
    expect(r1.kind).toBe("started");
    if (r1.kind !== "started") throw new Error("r1 应为 started");
    await withTenantTransaction({ tenantId, userId }, (db) =>
      db.idempotency.markFailedRetryable({
        id: r1.record.id,
        responseStatus: 503,
        responseBody: { error: "transient" },
        errorCode: "provider.unavailable"
      })
    );
    // 同 hash 再 begin → reclaim 重入 processing（started），复用同一行（按 PK 更新）、清空上次错误。
    const r2 = await withTenantTransaction({ tenantId, userId }, (db) =>
      db.idempotency.begin({ ...base, requestHash: hash })
    );
    expect(r2.kind).toBe("started");
    if (r2.kind === "started") {
      expect(r2.record.id).toBe(r1.record.id);
      expect(r2.record.status).toBe("processing");
      expect(r2.record.errorCode).toBeNull();
    }
  });

  it("幂等 reclaim：兼容旧 hash 重入后将记录升级为当前主 hash", async () => {
    const { userId, tenantId } = await seedTenant();
    const key = `chapter.create:${createUuidV7()}`;
    const base = {
      tenantId,
      userId,
      operationType: "chapter.create" as const,
      idempotencyKey: key,
      expiresAt: new Date(Date.now() + 15 * 60 * 1000)
    };
    const legacyHash = "d".repeat(64);
    const canonicalHash = "e".repeat(64);
    const first = await withTenantTransaction({ tenantId, userId }, (db) =>
      db.idempotency.begin({ ...base, requestHash: legacyHash })
    );
    if (first.kind !== "started") throw new Error("首次 begin 应 started");
    await withTenantTransaction({ tenantId, userId }, (db) =>
      db.idempotency.markFailedRetryable({
        id: first.record.id,
        responseStatus: 503,
        responseBody: { error: "transient" },
        errorCode: "system.unknown"
      })
    );

    const reclaimed = await withTenantTransaction({ tenantId, userId }, (db) =>
      db.idempotency.begin({
        ...base,
        requestHash: canonicalHash,
        compatibleRequestHashes: [legacyHash]
      })
    );
    expect(reclaimed.kind).toBe("started");
    if (reclaimed.kind === "started") {
      expect(reclaimed.record.id).toBe(first.record.id);
      expect(reclaimed.record.requestHash).toBe(canonicalHash);
      expect(reclaimed.record.status).toBe("processing");
    }
  });
});
