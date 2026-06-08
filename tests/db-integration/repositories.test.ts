/**
 * A.05-5 真 PG 集成矩阵：验证 A.05-1/-3/-4 的运行时行为（RLS 真隔离、append-only、advisory revision、
 * 表达式索引 upsert、幂等状态机、bootstrap）。需 docker PG + db:migrate + db:roles；用 `pnpm test:db` 跑。
 * 自隔离：每个用例用 createUuidV7 造全新 tenant/user/project，互不干扰，无需 truncate。
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import {
  buildSystemDb,
  buildTenantDb,
  createDbClient,
  createPgTransactions,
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

  it("findOwnerTenantByUser 返回 bootstrap 建的 tenant", async () => {
    const { userId, tenantId } = await seedTenant();
    const found = await withSystemTransaction((sys) => sys.tenants.findOwnerTenantByUser(userId));
    expect(found?.id).toBe(tenantId);
  });
});
