/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：验证LLM 调用计量与降级的调用、计量与失败场景。
 */

/**
 * A.04 meteredLlmCall 计量契约自测（DoD：mock provider + 内存 usage stub，断言记账行为）。
 *
 * 不连 PG：用内存数组当 llm_usage_events、内存 Map 当 quota_monthly_buckets，
 * withTenantTransaction 替身直接把同一个内存 UsageRepository 交给回调（模拟「同事务原子写」）。
 * 真实 PG UsageRepository 实现是 A.05，本测试只证明 A.04 的计量契约自洽且可实现。
 *
 * 覆盖：成功与失败 attempt 独立记账 / 定价与 provider-attempt 预检 / 归因（结构空 + 强校验跨项目/不可见/缺钩子）/
 * 跨月分桶 / 账期用户时区解析 fail-fast + 时区对齐（正偏移跨月 + 负偏移/缺钩子回退）/ 记账写失败阻断。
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
  ProviderAttemptError,
  meteredLlmCall
} from "@narrative-maestro/llm";
import type {
  LlmProvider,
  LlmProviderResult,
  MeteredLlmCallDeps,
  MeteredLlmCallInput,
  MeteringContext,
  ModelPricingTable,
  ProviderAttemptPlan,
  ResolveChapterProjectId
} from "@narrative-maestro/llm";

const TENANT_A = "00000000-0000-7000-8000-00000000000a";
const USER_A = "00000000-0000-7000-8000-0000000000a1";
const PROJECT_A = "00000000-0000-7000-8000-0000000000p1";
const PROJECT_B = "00000000-0000-7000-8000-0000000000p2";
const CHAPTER_A = "00000000-0000-7000-8000-0000000000c1";
const MOCK_PROVIDER_ID = "mock";
const FALLBACK_MODEL = "mock-chat-lite";
const CALL_PRIMARY = "00000000-0000-7000-8000-0000000000d1";
const CALL_SECONDARY = "00000000-0000-7000-8000-0000000000d2";

// mock 模型单价（微元/token）：取整数让成本可手算核对。input 类 2、output 6。
const PRICING: ModelPricingTable = {
  "mock-chat": { inputPerToken: 2, outputPerToken: 6 },
  [FALLBACK_MODEL]: { inputPerToken: 1, outputPerToken: 4 }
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
    listTaskUsage: (taskId, chapterId) =>
      Promise.resolve(events.filter((event) => event.taskId === taskId && event.chapterId === chapterId)),
    listProjectTaskUsage: (taskId, projectId) =>
      Promise.resolve(
        events.filter(
          (event) => event.taskId === taskId && event.projectId === projectId && event.chapterId === null
        )
      ),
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
    callId: CALL_PRIMARY,
    providerRequestId: null,
    model: "mock-chat",
    content: "生成的正文片段",
    usage: { inputTokens: 1000, outputTokens: 500, cacheHitTokens: 200, cacheCreationTokens: 0 },
    status: "succeeded",
    contextCapacity: { used: 1700, limit: 128000, utilization: 1700 / 128000 },
    finishReason: "stop",
    errorCode: null,
    ...over
  };
}

const baseInput: MeteredLlmCallInput = {
  taskId: "task-1",
  taskKind: "writer_chapter_draft",
  modelRequested: "mock-chat",
  attempt: {
    callId: CALL_PRIMARY,
    attemptNo: 1,
    reason: "primary",
    model: "mock-chat",
    providerId: MOCK_PROVIDER_ID
  },
  messages: [{ role: "user", content: "写第一章" }],
  maxOutputTokens: 8000,
  traceId: "trace-1"
};

type AttemptInput = Omit<ProviderAttemptPlan, "callId"> & { readonly callId?: string };

function withAttempt(
  attempt: Readonly<AttemptInput>,
  over: Partial<Omit<MeteredLlmCallInput, "attempt">> = {}
): MeteredLlmCallInput {
  return { ...baseInput, ...over, attempt: { callId: attempt.callId ?? CALL_PRIMARY, ...attempt } };
}

// 章节→项目归属解析钩子工厂：按固定映射返回 chapter 的 owner project（未登记 → null，模拟不存在/不可见）。
function chapterOwnedBy(owners: Readonly<Record<string, string>>): ResolveChapterProjectId {
  return (_ctx, chapterId) => Promise.resolve(owners[chapterId] ?? null);
}

function makeDeps(
  provider: LlmProvider,
  over: Partial<
    Pick<
      MeteredLlmCallDeps,
      "withTenantTransaction" | "clock" | "resolveChapterProjectId" | "resolveUserTimezone"
    >
  > = {}
): MeteredLlmCallDeps {
  return {
    provider,
    withTenantTransaction: over.withTenantTransaction ?? makeUsageStore().withTenantTransaction,
    pricing: PRICING,
    providerCostMultiplier: () => 1,
    clock: over.clock ?? { now: (): Date => new Date("2026-06-15T10:00:00.000Z") },
    currency: "CNY",
    ...(over.resolveChapterProjectId !== undefined
      ? { resolveChapterProjectId: over.resolveChapterProjectId }
      : {}),
    ...(over.resolveUserTimezone !== undefined ? { resolveUserTimezone: over.resolveUserTimezone } : {})
  };
}

describe("meteredLlmCall —— 计量契约（mock 自测）", () => {
  it("成功记账：返回手算成本，写 1 条 succeeded 流水 + user/project 双 bucket", async () => {
    const store = makeUsageStore();
    const provider = new MockLlmProvider(MOCK_PROVIDER_ID, () => okResult());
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
    const provider = new MockLlmProvider(MOCK_PROVIDER_ID, () =>
      okResult({
        status: "partial_failed",
        content: "只写到一半就断流的正文…",
        errorCode: "llm.network_error",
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
    expect(store.events[0]?.errorCode).toBe("llm.network_error");
    expect(store.buckets.get(`user:${USER_A}:-:2026-06-01`)?.inputTokensConsumed).toBe(1000);
  });

  it("归因结构校验：chapterId 非空但 projectId 为空 → AttributionError，不调 provider、不写流水", async () => {
    const store = makeUsageStore();
    let providerCalls = 0;
    const provider = new MockLlmProvider(MOCK_PROVIDER_ID, () => {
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
    const provider = new MockLlmProvider(MOCK_PROVIDER_ID, () => {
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
    const provider = new MockLlmProvider(MOCK_PROVIDER_ID, () => {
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
    const provider = new MockLlmProvider(MOCK_PROVIDER_ID, () => {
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
    const provider = new MockLlmProvider(MOCK_PROVIDER_ID, () => {
      seq += 1;
      return okResult({
        callId: seq === 1 ? CALL_PRIMARY : CALL_SECONDARY
      });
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
    const second = await meteredLlmCall(
      deps,
      ctx,
      withAttempt({
        callId: CALL_SECONDARY,
        attemptNo: 2,
        reason: "retry",
        model: "mock-chat",
        providerId: MOCK_PROVIDER_ID
      })
    );

    expect(first.periodMonth).toBe("2026-06-01");
    expect(second.periodMonth).toBe("2026-07-01");
    expect(store.events).toHaveLength(2);
    // 两个月各一个 user bucket，各自只含本月一次调用的 5040，不混。
    expect(store.buckets.get(`user:${USER_A}:-:2026-06-01`)?.costConsumedMicrounits).toBe(5040);
    expect(store.buckets.get(`user:${USER_A}:-:2026-07-01`)?.costConsumedMicrounits).toBe(5040);
  });

  it("用户时区 resolver reject → provider 前 fail-fast，不烧 token、不进入 usage 事务", async () => {
    const store = makeUsageStore();
    let providerCalls = 0;
    const provider = new MockLlmProvider(MOCK_PROVIDER_ID, () => {
      providerCalls += 1;
      return okResult();
    });
    let ledgerTransactionCalls = 0;
    const countingTransaction: WithTenantTransaction = (tenantCtx, fn) => {
      ledgerTransactionCalls += 1;
      return store.withTenantTransaction(tenantCtx, fn);
    };
    const timezoneFailure = new Error("user timezone lookup failed");
    let timezoneResolverCalls = 0;
    const deps = makeDeps(provider, {
      withTenantTransaction: countingTransaction,
      resolveUserTimezone: () => {
        timezoneResolverCalls += 1;
        return Promise.reject(timezoneFailure);
      }
    });
    const ctx: MeteringContext = {
      tenantId: TENANT_A,
      userId: USER_A,
      projectId: PROJECT_A,
      chapterId: null
    };

    await expect(meteredLlmCall(deps, ctx, baseInput)).rejects.toBe(timezoneFailure);
    expect(timezoneResolverCalls).toBe(1);
    expect(providerCalls).toBe(0);
    expect(ledgerTransactionCalls).toBe(0);
    expect(store.events).toHaveLength(0);
    expect(store.buckets.size).toBe(0);
  });

  it.each([
    {
      label: "primary",
      modelRequested: "unpriced-primary",
      attempt: {
        attemptNo: 1,
        reason: "primary" as const,
        model: "unpriced-primary",
        providerId: MOCK_PROVIDER_ID
      }
    },
    {
      label: "model_downgrade",
      modelRequested: "mock-chat",
      attempt: {
        attemptNo: 2,
        reason: "model_downgrade" as const,
        model: "unpriced-fallback",
        providerId: MOCK_PROVIDER_ID
      }
    }
  ])(
    "未登记 $label attempt 单价 → provider 前 UnknownModelPricingError",
    async ({ modelRequested, attempt }) => {
      const store = makeUsageStore();
      let providerCalls = 0;
      const provider = new MockLlmProvider(MOCK_PROVIDER_ID, () => {
        providerCalls += 1;
        return okResult();
      });
      const deps = makeDeps(provider, { withTenantTransaction: store.withTenantTransaction });
      const ctx: MeteringContext = {
        tenantId: TENANT_A,
        userId: USER_A,
        projectId: PROJECT_A,
        chapterId: null
      };

      const outcome = meteredLlmCall(deps, ctx, withAttempt(attempt, { modelRequested }));
      await expect(outcome).rejects.toMatchObject({
        name: "UnknownModelPricingError",
        model: attempt.model
      });
      expect(providerCalls).toBe(0);
      expect(store.events).toHaveLength(0);
      expect(store.buckets.size).toBe(0);
    }
  );

  it("attempt.providerId 与具体 adapter 不匹配 → provider 前 ProviderAttemptError", async () => {
    const store = makeUsageStore();
    let providerCalls = 0;
    const provider = new MockLlmProvider("actual-provider", () => {
      providerCalls += 1;
      return okResult();
    });
    const deps = makeDeps(provider, { withTenantTransaction: store.withTenantTransaction });
    const ctx: MeteringContext = {
      tenantId: TENANT_A,
      userId: USER_A,
      projectId: PROJECT_A,
      chapterId: null
    };
    const input = withAttempt({
      attemptNo: 1,
      reason: "primary",
      model: "mock-chat",
      providerId: "planned-provider"
    });

    await expect(meteredLlmCall(deps, ctx, input)).rejects.toBeInstanceOf(ProviderAttemptError);
    expect(providerCalls).toBe(0);
    expect(store.events).toHaveLength(0);
    expect(store.buckets.size).toBe(0);
  });

  it("attemptNo 非正安全整数 → provider 前 ProviderAttemptError", async () => {
    const store = makeUsageStore();
    let providerCalls = 0;
    const provider = new MockLlmProvider(MOCK_PROVIDER_ID, () => {
      providerCalls += 1;
      return okResult();
    });
    const deps = makeDeps(provider, { withTenantTransaction: store.withTenantTransaction });
    const ctx: MeteringContext = {
      tenantId: TENANT_A,
      userId: USER_A,
      projectId: PROJECT_A,
      chapterId: null
    };
    const input = withAttempt({
      attemptNo: 0,
      reason: "primary",
      model: "mock-chat",
      providerId: MOCK_PROVIDER_ID
    });

    await expect(meteredLlmCall(deps, ctx, input)).rejects.toBeInstanceOf(ProviderAttemptError);
    expect(providerCalls).toBe(0);
    expect(store.events).toHaveLength(0);
    expect(store.buckets.size).toBe(0);
  });

  const invalidProviderResults: readonly (readonly [string, Partial<LlmProviderResult>])[] = [
    ["callId 与计划不一致", { callId: CALL_SECONDARY }],
    ["model 与计划不一致", { model: FALLBACK_MODEL }],
    [
      "usage 出现负数",
      { usage: { inputTokens: -1, outputTokens: 1, cacheHitTokens: 0, cacheCreationTokens: 0 } }
    ],
    ["succeeded 却没有正文", { content: "" }]
  ];

  it.each(invalidProviderResults)(
    "provider 终态非法（%s）→ 落账前 ProviderAttemptError",
    async (_name, over) => {
      const store = makeUsageStore();
      let providerCalls = 0;
      const provider = new MockLlmProvider(MOCK_PROVIDER_ID, () => {
        providerCalls += 1;
        return okResult(over);
      });
      const deps = makeDeps(provider, { withTenantTransaction: store.withTenantTransaction });
      const ctx: MeteringContext = {
        tenantId: TENANT_A,
        userId: USER_A,
        projectId: PROJECT_A,
        chapterId: null
      };

      await expect(meteredLlmCall(deps, ctx, baseInput)).rejects.toBeInstanceOf(ProviderAttemptError);
      expect(providerCalls).toBe(1);
      expect(store.events).toHaveLength(0);
      expect(store.buckets.size).toBe(0);
    }
  );

  it("attempt 模型单价含负值 → provider 前 InvalidModelPricingError", async () => {
    const store = makeUsageStore();
    let providerCalls = 0;
    const provider = new MockLlmProvider(MOCK_PROVIDER_ID, () => {
      providerCalls += 1;
      return okResult();
    });
    const deps: MeteredLlmCallDeps = {
      ...makeDeps(provider, { withTenantTransaction: store.withTenantTransaction }),
      pricing: {
        ...PRICING,
        "mock-chat": { inputPerToken: -1, outputPerToken: 6 }
      }
    };
    const ctx: MeteringContext = {
      tenantId: TENANT_A,
      userId: USER_A,
      projectId: PROJECT_A,
      chapterId: null
    };

    const outcome = meteredLlmCall(deps, ctx, baseInput);
    await expect(outcome).rejects.toMatchObject({
      name: "InvalidModelPricingError",
      model: "mock-chat",
      field: "inputPerToken",
      value: -1
    });
    expect(providerCalls).toBe(0);
    expect(store.events).toHaveLength(0);
    expect(store.buckets.size).toBe(0);
  });

  it("provider multiplier 非有限非负数 → provider 前 InvalidProviderCostMultiplierError", async () => {
    const store = makeUsageStore();
    let providerCalls = 0;
    const provider = new MockLlmProvider(MOCK_PROVIDER_ID, () => {
      providerCalls += 1;
      return okResult();
    });
    const deps: MeteredLlmCallDeps = {
      ...makeDeps(provider, { withTenantTransaction: store.withTenantTransaction }),
      providerCostMultiplier: () => Number.POSITIVE_INFINITY
    };
    const ctx: MeteringContext = {
      tenantId: TENANT_A,
      userId: USER_A,
      projectId: PROJECT_A,
      chapterId: null
    };

    await expect(meteredLlmCall(deps, ctx, baseInput)).rejects.toMatchObject({
      name: "InvalidProviderCostMultiplierError",
      providerId: MOCK_PROVIDER_ID,
      multiplier: Number.POSITIVE_INFINITY
    });
    expect(providerCalls).toBe(0);
    expect(store.events).toHaveLength(0);
    expect(store.buckets.size).toBe(0);
  });

  it("已定价 model_downgrade → 保留原 modelRequested，并按 attempt 记录实际 model/provider", async () => {
    const store = makeUsageStore();
    const provider = new MockLlmProvider(MOCK_PROVIDER_ID, (request) => {
      expect(request.model).toBe(FALLBACK_MODEL);
      return okResult({ callId: CALL_SECONDARY, model: FALLBACK_MODEL });
    });
    const deps = makeDeps(provider, { withTenantTransaction: store.withTenantTransaction });
    const ctx: MeteringContext = {
      tenantId: TENANT_A,
      userId: USER_A,
      projectId: PROJECT_A,
      chapterId: null
    };
    const input = withAttempt({
      callId: CALL_SECONDARY,
      attemptNo: 2,
      reason: "model_downgrade",
      model: FALLBACK_MODEL,
      providerId: MOCK_PROVIDER_ID
    });

    const result = await meteredLlmCall(deps, ctx, input);

    expect(result).toMatchObject({
      callId: CALL_SECONDARY,
      modelRequested: "mock-chat",
      modelUsed: FALLBACK_MODEL,
      providerUsed: MOCK_PROVIDER_ID,
      costMicrounits: 3020
    });
    expect(store.events).toHaveLength(1);
    expect(store.events[0]).toMatchObject({
      modelRequested: "mock-chat",
      modelUsed: FALLBACK_MODEL,
      provider: MOCK_PROVIDER_ID,
      costMicrounits: 3020
    });
  });

  it("两个物理 attempts 各自记独立流水：失败已耗 token 与后续降级成功都进入 bucket", async () => {
    const store = makeUsageStore();
    let providerCalls = 0;
    const provider = new MockLlmProvider(MOCK_PROVIDER_ID, (request) => {
      providerCalls += 1;
      if (providerCalls === 1) {
        expect(request.model).toBe("mock-chat");
        return okResult({
          callId: CALL_PRIMARY,
          content: "",
          status: "failed",
          errorCode: "llm.provider_timeout",
          usage: { inputTokens: 100, outputTokens: 50, cacheHitTokens: 0, cacheCreationTokens: 0 }
        });
      }
      expect(request.model).toBe(FALLBACK_MODEL);
      return okResult({
        callId: CALL_SECONDARY,
        model: FALLBACK_MODEL,
        usage: { inputTokens: 80, outputTokens: 40, cacheHitTokens: 0, cacheCreationTokens: 0 }
      });
    });
    const deps = makeDeps(provider, { withTenantTransaction: store.withTenantTransaction });
    const ctx: MeteringContext = {
      tenantId: TENANT_A,
      userId: USER_A,
      projectId: PROJECT_A,
      chapterId: null
    };

    const failed = await meteredLlmCall(
      deps,
      ctx,
      withAttempt({
        callId: CALL_PRIMARY,
        attemptNo: 1,
        reason: "primary",
        model: "mock-chat",
        providerId: MOCK_PROVIDER_ID
      })
    );
    expect(failed).toMatchObject({ status: "failed", costMicrounits: 500 });
    expect(store.events).toHaveLength(1);
    expect(store.buckets.get(`user:${USER_A}:-:2026-06-01`)).toMatchObject({
      inputTokensConsumed: 100,
      outputTokensConsumed: 50,
      costConsumedMicrounits: 500
    });
    expect(store.buckets.get(`project:${USER_A}:${PROJECT_A}:2026-06-01`)).toMatchObject({
      inputTokensConsumed: 100,
      outputTokensConsumed: 50,
      costConsumedMicrounits: 500
    });

    const succeeded = await meteredLlmCall(
      deps,
      ctx,
      withAttempt({
        callId: CALL_SECONDARY,
        attemptNo: 2,
        reason: "model_downgrade",
        model: FALLBACK_MODEL,
        providerId: MOCK_PROVIDER_ID
      })
    );

    expect(providerCalls).toBe(2);
    expect(succeeded).toMatchObject({ status: "succeeded", costMicrounits: 240 });
    expect(store.events).toHaveLength(2);
    expect(store.events).toEqual([
      expect.objectContaining({
        callId: CALL_PRIMARY,
        status: "failed",
        modelRequested: "mock-chat",
        modelUsed: "mock-chat",
        inputTokens: 100,
        outputTokens: 50,
        costMicrounits: 500,
        errorCode: "llm.provider_timeout"
      }),
      expect.objectContaining({
        callId: CALL_SECONDARY,
        status: "succeeded",
        modelRequested: "mock-chat",
        modelUsed: FALLBACK_MODEL,
        inputTokens: 80,
        outputTokens: 40,
        costMicrounits: 240
      })
    ]);
    for (const bucket of [
      store.buckets.get(`user:${USER_A}:-:2026-06-01`),
      store.buckets.get(`project:${USER_A}:${PROJECT_A}:2026-06-01`)
    ]) {
      expect(bucket).toMatchObject({
        inputTokensConsumed: 180,
        outputTokensConsumed: 90,
        costConsumedMicrounits: 740
      });
    }
  });

  it("账期按用户时区对齐：UTC 仍是上月、用户时区(UTC+8)已跨月 → 归入新月", async () => {
    const store = makeUsageStore();
    const provider = new MockLlmProvider(MOCK_PROVIDER_ID, () => okResult());
    // 2026-06-30T16:30Z：UTC 还是 6 月，但 Asia/Shanghai(UTC+8) 本地已是 7-01 00:30。
    const deps = makeDeps(provider, {
      withTenantTransaction: store.withTenantTransaction,
      clock: { now: (): Date => new Date("2026-06-30T16:30:00.000Z") },
      resolveUserTimezone: () => Promise.resolve("Asia/Shanghai")
    });
    const ctx: MeteringContext = { tenantId: TENANT_A, userId: USER_A, projectId: null, chapterId: null };

    const result = await meteredLlmCall(deps, ctx, baseInput);
    // 按用户时区归 7 月，而非 UTC 的 6 月；流水与返回一致。
    expect(result.periodMonth).toBe("2026-07-01");
    expect(store.events[0]?.periodMonth).toBe("2026-07-01");
  });

  it("账期按用户时区对齐：负偏移(America/New_York)本地未跨月仍归旧月；缺钩子回退默认时区(非 UTC)", async () => {
    const provider = new MockLlmProvider(MOCK_PROVIDER_ID, () => okResult());
    const ctx: MeteringContext = { tenantId: TENANT_A, userId: USER_A, projectId: null, chapterId: null };

    // 2026-07-01T02:00Z：UTC 已 7 月，但 America/New_York(UTC-4) 本地是 6-30 22:00 → 仍归 6 月。
    const nyDeps = makeDeps(provider, {
      clock: { now: (): Date => new Date("2026-07-01T02:00:00.000Z") },
      resolveUserTimezone: () => Promise.resolve("America/New_York")
    });
    expect((await meteredLlmCall(nyDeps, ctx, baseInput)).periodMonth).toBe("2026-06-01");

    // 缺省未注入 resolveUserTimezone：回退 Asia/Shanghai 而非 UTC。
    // 2026-06-30T16:30Z UTC 看是 6 月，SH(UTC+8) 本地已 7-01 → 7 月（证明缺省不是 UTC）。
    const defaultDeps = makeDeps(provider, {
      clock: { now: (): Date => new Date("2026-06-30T16:30:00.000Z") }
    });
    expect((await meteredLlmCall(defaultDeps, ctx, baseInput)).periodMonth).toBe("2026-07-01");
  });

  it("记账写失败阻断业务：usage 事务抛错 → meteredLlmCall 抛 MeteringWriteError", async () => {
    const provider = new MockLlmProvider(MOCK_PROVIDER_ID, () => okResult());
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
