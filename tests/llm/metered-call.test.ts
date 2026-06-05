/**
 * A.04 meteredLlmCall 计量契约自测（DoD：mock provider + 内存 usage stub，断言记账行为）。
 *
 * 不连 PG：用内存数组当 llm_usage_events、内存 Map 当 quota_monthly_buckets，
 * withTenantTransaction 替身直接把同一个内存 UsageRepository 交给回调（模拟「同事务原子写」）。
 * 真实 PG UsageRepository 实现是 A.05，本测试只证明 A.04 的计量契约自洽且可实现。
 *
 * 覆盖 8 条：成功记账 / partial_failed 记账 / 归因（结构空 + 强校验跨项目/不可见/缺钩子）/ 跨月分桶 / 记账写失败阻断。
 */
import { describe, expect, it } from "vitest";

import type {
  LlmUsageEventRecord,
  QuotaMonthlyBucketRecord,
  TenantDb,
  UsageRepository,
  WithTenantTransaction
} from "@narrative-maestro/core";
import {
  AttributionError,
  MeteringWriteError,
  MockLlmProvider,
  meteredLlmCall
} from "@narrative-maestro/llm";
import type {
  LlmProvider,
  LlmProviderResult,
  MeteredLlmCallDeps,
  MeteredLlmCallInput,
  MeteringContext,
  ModelPricingTable,
  ResolveChapterProjectId
} from "@narrative-maestro/llm";

const TENANT_A = "00000000-0000-7000-8000-00000000000a";
const USER_A = "00000000-0000-7000-8000-0000000000a1";
const PROJECT_A = "00000000-0000-7000-8000-0000000000p1";
const PROJECT_B = "00000000-0000-7000-8000-0000000000p2";
const CHAPTER_A = "00000000-0000-7000-8000-0000000000c1";

// mock 模型单价（微元/token）：取整数让成本可手算核对。input 类 2、output 6。
const PRICING: ModelPricingTable = {
  "mock-chat": { inputPerToken: 2, outputPerToken: 6 }
};

const FIXED_OCCURRED_AT = new Date("2026-06-15T00:00:00.000Z");

// 内存 UsageRepository + withTenantTransaction 替身；events / buckets 暴露给断言。
function makeUsageStore(): {
  withTenantTransaction: WithTenantTransaction;
  events: readonly LlmUsageEventRecord[];
  buckets: ReadonlyMap<string, QuotaMonthlyBucketRecord>;
} {
  const events: LlmUsageEventRecord[] = [];
  const buckets = new Map<string, QuotaMonthlyBucketRecord>();
  let idSeq = 0;
  const nextId = (): string => {
    idSeq += 1;
    return `00000000-0000-7000-8000-${idSeq.toString().padStart(12, "0")}`;
  };
  const bucketKey = (scope: string, userId: string, projectId: string | null, periodMonth: string): string =>
    `${scope}:${userId}:${projectId ?? "-"}:${periodMonth}`;

  const usage: UsageRepository = {
    appendUsageEvent: (input) => {
      const record: LlmUsageEventRecord = {
        id: nextId(),
        tenantId: input.tenantId,
        userId: input.userId,
        projectId: input.projectId ?? null,
        chapterId: input.chapterId ?? null,
        callId: input.callId,
        taskId: input.taskId,
        taskKind: input.taskKind,
        provider: input.provider,
        modelRequested: input.modelRequested,
        modelUsed: input.modelUsed,
        status: input.status,
        isByok: input.isByok,
        inputTokens: input.inputTokens,
        outputTokens: input.outputTokens,
        cacheHitTokens: input.cacheHitTokens,
        cacheCreationTokens: input.cacheCreationTokens,
        costMicrounits: input.costMicrounits,
        currency: input.currency,
        traceId: input.traceId,
        errorCode: input.errorCode ?? null,
        periodMonth: input.periodMonth,
        occurredAt: FIXED_OCCURRED_AT
      };
      events.push(record);
      return Promise.resolve(record);
    },
    upsertMonthlyBucket: (delta) => {
      const key = bucketKey(delta.scope, delta.userId, delta.projectId, delta.periodMonth);
      const base: QuotaMonthlyBucketRecord = buckets.get(key) ?? {
        id: nextId(),
        tenantId: delta.tenantId,
        userId: delta.userId,
        projectId: delta.projectId,
        scope: delta.scope,
        periodMonth: delta.periodMonth,
        inputTokensConsumed: 0,
        outputTokensConsumed: 0,
        cacheHitTokensConsumed: 0,
        cacheCreationTokensConsumed: 0,
        costConsumedMicrounits: 0,
        currency: delta.currency,
        tokenLimitInput: null,
        tokenLimitOutput: null,
        costLimitMicrounits: null,
        warnThresholdReached: false,
        hardLimitReached: false,
        recomputedAt: null,
        updatedAt: FIXED_OCCURRED_AT
      };
      const updated: QuotaMonthlyBucketRecord = {
        ...base,
        inputTokensConsumed: base.inputTokensConsumed + delta.inputTokens,
        outputTokensConsumed: base.outputTokensConsumed + delta.outputTokens,
        cacheHitTokensConsumed: base.cacheHitTokensConsumed + delta.cacheHitTokens,
        cacheCreationTokensConsumed: base.cacheCreationTokensConsumed + delta.cacheCreationTokens,
        costConsumedMicrounits: base.costConsumedMicrounits + delta.costMicrounits
      };
      buckets.set(key, updated);
      return Promise.resolve(updated);
    }
  };

  // 测试 mock：meteredLlmCall 只触达 tx.usage，其余 repo 不构造（计量路径不需要）。
  const withTenantTransaction: WithTenantTransaction = (_ctx, fn) => {
    const tenantDb = { usage } as unknown as TenantDb;
    return fn(tenantDb);
  };
  return { withTenantTransaction, events, buckets };
}

// 成功结果工厂：默认 succeeded + mock 模型/provider，可覆盖局部字段。
function okResult(over: Partial<LlmProviderResult> = {}): LlmProviderResult {
  return {
    callId: "call-1",
    modelUsed: "mock-chat",
    providerUsed: "mock",
    content: "生成的正文片段",
    usage: { inputTokens: 1000, outputTokens: 500, cacheHitTokens: 200, cacheCreationTokens: 0 },
    status: "succeeded",
    contextCapacity: { used: 1700, limit: 128000, utilization: 1700 / 128000 },
    ...over
  };
}

const baseInput: MeteredLlmCallInput = {
  taskId: "task-1",
  taskKind: "writer_chapter_draft",
  model: "mock-chat",
  messages: [{ role: "user", content: "写第一章" }],
  budgetTokens: 8000,
  traceId: "trace-1"
};

// 章节→项目归属解析钩子工厂：按固定映射返回 chapter 的 owner project（未登记 → null，模拟不存在/不可见）。
function chapterOwnedBy(owners: Readonly<Record<string, string>>): ResolveChapterProjectId {
  return (_ctx, chapterId) => Promise.resolve(owners[chapterId] ?? null);
}

function makeDeps(
  provider: LlmProvider,
  over: Partial<Pick<MeteredLlmCallDeps, "withTenantTransaction" | "clock" | "resolveChapterProjectId">> = {}
): MeteredLlmCallDeps {
  return {
    provider,
    withTenantTransaction: over.withTenantTransaction ?? makeUsageStore().withTenantTransaction,
    pricing: PRICING,
    clock: over.clock ?? { now: (): Date => new Date("2026-06-15T10:00:00.000Z") },
    currency: "CNY",
    ...(over.resolveChapterProjectId !== undefined
      ? { resolveChapterProjectId: over.resolveChapterProjectId }
      : {})
  };
}

describe("meteredLlmCall —— 计量契约（mock 自测）", () => {
  it("成功记账：返回手算成本，写 1 条 succeeded 流水 + user/project 双 bucket", async () => {
    const store = makeUsageStore();
    const provider = new MockLlmProvider(() => okResult());
    const deps = makeDeps(provider, {
      withTenantTransaction: store.withTenantTransaction,
      resolveChapterProjectId: chapterOwnedBy({ [CHAPTER_A]: PROJECT_A })
    });
    const ctx: MeteringContext = {
      tenantId: TENANT_A,
      userId: USER_A,
      projectId: PROJECT_A,
      chapterId: CHAPTER_A
    };

    const result = await meteredLlmCall(deps, ctx, baseInput);

    // cost = 1000×1×2 + 500×1×6 + 200×0.1×2 + 0 = 2000 + 3000 + 40 = 5040（chapter 归因校验通过：实属 A）
    expect(result.costMicrounits).toBe(5040);
    expect(result.status).toBe("succeeded");
    expect(result.currency).toBe("CNY");
    expect(result.periodMonth).toBe("2026-06-01");
    expect(result.modelRequested).toBe("mock-chat");

    expect(store.events).toHaveLength(1);
    const ev = store.events[0];
    expect(ev?.status).toBe("succeeded");
    expect(ev?.taskKind).toBe("writer_chapter_draft");
    expect(ev?.costMicrounits).toBe(5040);
    expect(ev?.isByok).toBe(false);
    expect(ev?.chapterId).toBe(CHAPTER_A);

    // user bucket（projectId=null）+ project bucket（projectId=PROJECT_A）各累加一次。
    expect(store.buckets.get(`user:${USER_A}:-:2026-06-01`)?.costConsumedMicrounits).toBe(5040);
    expect(store.buckets.get(`project:${USER_A}:${PROJECT_A}:2026-06-01`)?.costConsumedMicrounits).toBe(5040);
  });

  it("partial_failed 记账：部分失败（有部分 content + 已耗 token）→ 记 partial_failed 流水，token 仍计入", async () => {
    const store = makeUsageStore();
    const provider = new MockLlmProvider(() =>
      okResult({
        status: "partial_failed",
        content: "只写到一半就断流的正文…",
        errorCode: "provider.stream_truncated",
        usage: { inputTokens: 1000, outputTokens: 200, cacheHitTokens: 0, cacheCreationTokens: 0 }
      })
    );
    const deps = makeDeps(provider, { withTenantTransaction: store.withTenantTransaction });
    const ctx: MeteringContext = {
      tenantId: TENANT_A,
      userId: USER_A,
      projectId: PROJECT_A,
      chapterId: null
    };

    const result = await meteredLlmCall(deps, ctx, baseInput);

    // cost = 1000×1×2 + 200×1×6 = 2000 + 1200 = 3200（部分失败但已耗 token 照计）
    expect(result.status).toBe("partial_failed");
    expect(result.costMicrounits).toBe(3200);
    expect(store.events).toHaveLength(1);
    expect(store.events[0]?.status).toBe("partial_failed");
    expect(store.events[0]?.errorCode).toBe("provider.stream_truncated");
    expect(store.buckets.get(`user:${USER_A}:-:2026-06-01`)?.inputTokensConsumed).toBe(1000);
  });

  it("归因结构校验：chapterId 非空但 projectId 为空 → AttributionError，不调 provider、不写流水", async () => {
    const store = makeUsageStore();
    let providerCalls = 0;
    const provider = new MockLlmProvider(() => {
      providerCalls += 1;
      return okResult();
    });
    const deps = makeDeps(provider, { withTenantTransaction: store.withTenantTransaction });
    const ctx: MeteringContext = {
      tenantId: TENANT_A,
      userId: USER_A,
      projectId: null,
      chapterId: CHAPTER_A
    };

    await expect(meteredLlmCall(deps, ctx, baseInput)).rejects.toBeInstanceOf(AttributionError);
    expect(providerCalls).toBe(0);
    expect(store.events).toHaveLength(0);
  });

  it("归因强校验·跨项目：章节实属 B 却归因 A → AttributionError，不调 provider、不写流水", async () => {
    const store = makeUsageStore();
    let providerCalls = 0;
    const provider = new MockLlmProvider(() => {
      providerCalls += 1;
      return okResult();
    });
    const deps = makeDeps(provider, {
      withTenantTransaction: store.withTenantTransaction,
      resolveChapterProjectId: chapterOwnedBy({ [CHAPTER_A]: PROJECT_B })
    });
    const ctx: MeteringContext = {
      tenantId: TENANT_A,
      userId: USER_A,
      projectId: PROJECT_A,
      chapterId: CHAPTER_A
    };

    await expect(meteredLlmCall(deps, ctx, baseInput)).rejects.toBeInstanceOf(AttributionError);
    expect(providerCalls).toBe(0);
    expect(store.events).toHaveLength(0);
  });

  it("归因强校验·章节不可见：resolver 返回 null（不存在/跨租户）→ AttributionError，不写流水", async () => {
    const store = makeUsageStore();
    let providerCalls = 0;
    const provider = new MockLlmProvider(() => {
      providerCalls += 1;
      return okResult();
    });
    const deps = makeDeps(provider, {
      withTenantTransaction: store.withTenantTransaction,
      resolveChapterProjectId: chapterOwnedBy({}) // 空映射：任何 chapterId 解析为 null
    });
    const ctx: MeteringContext = {
      tenantId: TENANT_A,
      userId: USER_A,
      projectId: PROJECT_A,
      chapterId: CHAPTER_A
    };

    await expect(meteredLlmCall(deps, ctx, baseInput)).rejects.toBeInstanceOf(AttributionError);
    expect(providerCalls).toBe(0);
    expect(store.events).toHaveLength(0);
  });

  it("归因强校验·缺钩子：带 chapterId 却没注入 resolveChapterProjectId → AttributionError（配置错误）", async () => {
    const store = makeUsageStore();
    let providerCalls = 0;
    const provider = new MockLlmProvider(() => {
      providerCalls += 1;
      return okResult();
    });
    const deps = makeDeps(provider, { withTenantTransaction: store.withTenantTransaction });
    const ctx: MeteringContext = {
      tenantId: TENANT_A,
      userId: USER_A,
      projectId: PROJECT_A,
      chapterId: CHAPTER_A
    };

    await expect(meteredLlmCall(deps, ctx, baseInput)).rejects.toBeInstanceOf(AttributionError);
    expect(providerCalls).toBe(0);
    expect(store.events).toHaveLength(0);
  });

  it("跨月分桶：注入时钟跨月 → 两条流水 periodMonth 不同，bucket 按月分桶互不累加", async () => {
    const store = makeUsageStore();
    let seq = 0;
    const provider = new MockLlmProvider(() => {
      seq += 1;
      return okResult({ callId: `call-${seq}` });
    });
    let now = new Date("2026-06-15T10:00:00.000Z");
    const deps = makeDeps(provider, {
      withTenantTransaction: store.withTenantTransaction,
      clock: { now: (): Date => now }
    });
    const ctx: MeteringContext = {
      tenantId: TENANT_A,
      userId: USER_A,
      projectId: null,
      chapterId: null
    };

    const first = await meteredLlmCall(deps, ctx, baseInput);
    now = new Date("2026-07-02T10:00:00.000Z");
    const second = await meteredLlmCall(deps, ctx, baseInput);

    expect(first.periodMonth).toBe("2026-06-01");
    expect(second.periodMonth).toBe("2026-07-01");
    expect(store.events).toHaveLength(2);
    // 两个月各一个 user bucket，各自只含本月一次调用的 5040，不混。
    expect(store.buckets.get(`user:${USER_A}:-:2026-06-01`)?.costConsumedMicrounits).toBe(5040);
    expect(store.buckets.get(`user:${USER_A}:-:2026-07-01`)?.costConsumedMicrounits).toBe(5040);
  });

  it("记账写失败阻断业务：usage 事务抛错 → meteredLlmCall 抛 MeteringWriteError", async () => {
    const provider = new MockLlmProvider(() => okResult());
    const failingTx: WithTenantTransaction = () => Promise.reject(new Error("pg connection lost"));
    const deps = makeDeps(provider, { withTenantTransaction: failingTx });
    const ctx: MeteringContext = {
      tenantId: TENANT_A,
      userId: USER_A,
      projectId: PROJECT_A,
      chapterId: null
    };

    await expect(meteredLlmCall(deps, ctx, baseInput)).rejects.toBeInstanceOf(MeteringWriteError);
  });
});
