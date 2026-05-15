import assert from "node:assert/strict";
import { test } from "vitest";
import {
  InMemoryBusinessStore,
  MeteringWriteError,
  createMockLlmProvider,
  meteredLlmCall,
  traceId
} from "../../packages/core/src/index.ts";

// 固定时钟是测试里的“可控硬件时钟”。
// 计费用例必须固定时间，否则跨月 reset、period_month 这类逻辑会随真实日期漂移。
function fixedClock(iso: string): () => Date {
  return () => new Date(iso);
}

// 这条测试守住最重要的数据隔离边界：
// Alice 创建的作品和章节，Bob 即使拿到了裸 ID，也不能读到。
// 类比 Linux：一个进程拿到别的 namespace 里的 inode 号，也不应该绕过 credential 检查直接访问。
test("tenant context isolates projects and chapters", () => {
  const store = new InMemoryBusinessStore(fixedClock("2026-05-18T10:00:00.000Z"));
  const alice = store.createUser({ email: "alice@example.com" });
  const bob = store.createUser({ email: "bob@example.com" });
  const aliceCtx = store.ensureDefaultTenantForUser(alice.id);
  const bobCtx = store.ensureDefaultTenantForUser(bob.id);

  const project = store.createProject(aliceCtx, {
    title: "第一本书",
    guidanceLevel: "balanced",
    autoAdvance: false
  });
  const chapter = store.createChapter(aliceCtx, {
    projectId: project.id,
    chapterNumber: 1,
    title: "第一章"
  });

  // 关键断言：业务 ID 必须是 UUIDv7。第 15 个字符是 UUID version nibble。
  assert.equal(alice.id[14], "7");
  assert.equal(project.id[14], "7");
  assert.equal(chapter.id[14], "7");
  assert.equal(store.getProject(aliceCtx, project.id)?.title, "第一本书");
  // 关键断言：同一个 project.id 在 Bob 的 TenantContext 下必须像“不存在”一样返回 null。
  assert.equal(store.getProject(bobCtx, project.id), null);
  assert.equal(store.getChapter(aliceCtx, chapter.id)?.title, "第一章");
  // 关键断言：章节也必须跟着 tenant 边界隔离，不能只靠 chapterId 查全局 Map。
  assert.equal(store.getChapter(bobCtx, chapter.id), null);
  assert.deepEqual(store.listChapters(bobCtx, project.id), []);
});

// 这条测试证明 LLM 调用不是“只返回文本”。
// 每次调用都必须同时写不可变 usage event，并更新月度 bucket。
// usage event 类似内核 journal；bucket 类似可重算的统计缓存。
test("meteredLlmCall records immutable usage event and monthly buckets", async () => {
  const store = new InMemoryBusinessStore(fixedClock("2026-05-18T10:00:00.000Z"));
  const user = store.createUser({ email: "writer@example.com", timezone: "Asia/Shanghai" });
  const ctx = store.ensureDefaultTenantForUser(user.id);
  const project = store.createProject(ctx, {
    title: "计量测试",
    guidanceLevel: "guided",
    autoAdvance: false
  });

  const result = await meteredLlmCall({
    ctx,
    ledger: store,
    provider: createMockLlmProvider({ text: "可计量的 mock 输出" }),
    request: {
      taskKind: "test_mock",
      messages: [{ role: "user", content: "请生成一段测试文本" }],
      model: "mock-metered",
      provider: "mock",
      projectId: project.id,
      chapterId: null,
      traceId: traceId("trace-usage-ok")
    },
    clock: fixedClock("2026-05-18T10:00:00.000Z")
  });

  assert.equal(result.ok, true);
  const events = store.listUsageEvents(ctx);
  // 关键断言：一次 LLM 调用必须产生一条计量流水。
  assert.equal(events.length, 1);
  const usageEvent = events[0];
  assert.ok(usageEvent);
  assert.equal(usageEvent.taskKind, "test_mock");
  assert.equal(usageEvent.periodMonth, "2026-05-01");
  assert.equal(usageEvent.status, "succeeded");

  const userBucket = store.getMonthlyBucket(ctx, "user", "2026-05-01");
  const projectBucket = store.getMonthlyBucket(ctx, "project", "2026-05-01", project.id);
  // 关键断言：用户级 bucket 与项目级 bucket 都从同一条 usage event 聚合而来。
  assert.equal(userBucket?.inputTokensConsumed, usageEvent.usage.inputTokens);
  assert.equal(projectBucket?.outputTokensConsumed, usageEvent.usage.outputTokens);
});

// 这条测试补上计量归因边界：
// usage event 如果带 chapterId，必须确认章节属于同一个 tenant，并且不能挂到另一个 project 的账上。
test("usage event rejects chapter attribution outside the requested project", async () => {
  const store = new InMemoryBusinessStore(fixedClock("2026-05-18T10:00:00.000Z"));
  const user = store.createUser({ email: "attribution@example.com" });
  const ctx = store.ensureDefaultTenantForUser(user.id);
  const projectA = store.createProject(ctx, {
    title: "项目 A",
    guidanceLevel: "balanced",
    autoAdvance: false
  });
  const projectB = store.createProject(ctx, {
    title: "项目 B",
    guidanceLevel: "balanced",
    autoAdvance: false
  });
  const chapterA = store.createChapter(ctx, {
    projectId: projectA.id,
    chapterNumber: 1,
    title: "A-1"
  });

  await assert.rejects(
    async () =>
      meteredLlmCall({
        ctx,
        ledger: store,
        provider: createMockLlmProvider({ text: "不能串项目归因" }),
        request: {
          taskKind: "test_mock",
          messages: [{ role: "user", content: "跨项目归因" }],
          model: "mock-metered",
          provider: "mock",
          projectId: projectB.id,
          chapterId: chapterA.id,
          traceId: traceId("trace-wrong-chapter-project")
        },
        clock: fixedClock("2026-05-18T10:00:00.000Z")
      }),
    MeteringWriteError
  );
  assert.equal(store.listUsageEvents(ctx).length, 0);
});

// 这条测试验证月度 reset 的边界。
// 2026-05-31 15:59 UTC 在 Asia/Shanghai 还是 5 月；
// 2026-05-31 16:01 UTC 在 Asia/Shanghai 已经是 6 月。
// 这能防止后面用服务器本地时区误算用户账期。
test("monthly reset puts usage into a new period without deleting old ledger", async () => {
  const store = new InMemoryBusinessStore();
  const user = store.createUser({ email: "month@example.com", timezone: "Asia/Shanghai" });
  const ctx = store.ensureDefaultTenantForUser(user.id);
  const project = store.createProject(ctx, {
    title: "跨月测试",
    guidanceLevel: "balanced",
    autoAdvance: false
  });

  for (const [iso, trace] of [
    ["2026-05-31T15:59:00.000Z", "trace-may"],
    ["2026-05-31T16:01:00.000Z", "trace-june"]
  ] as const) {
    await meteredLlmCall({
      ctx,
      ledger: store,
      provider: createMockLlmProvider({ text: "跨月输出" }),
      request: {
        taskKind: "test_mock",
        messages: [{ role: "user", content: "跨月计量" }],
        model: "mock-metered",
        provider: "mock",
        projectId: project.id,
        chapterId: null,
        traceId: traceId(trace)
      },
      clock: fixedClock(iso)
    });
  }

  // 关键断言：跨月不会清掉旧流水，流水是 append-only 的审计日志。
  assert.equal(store.listUsageEvents(ctx).length, 2);
  // 关键断言：两次调用分别落进 5 月和 6 月的 bucket。
  assert.notEqual(store.getMonthlyBucket(ctx, "user", "2026-05-01"), null);
  assert.notEqual(store.getMonthlyBucket(ctx, "user", "2026-06-01"), null);
});

// 这条测试守住“失败也要记账”的规则。
// 有些 provider 在输出截断、内容过滤或网络中断前已经消耗了 token；
// 如果 partial failure 不写 usage event，后面成本会凭空消失。
test("partial provider failure still records usage", async () => {
  const store = new InMemoryBusinessStore(fixedClock("2026-06-03T10:00:00.000Z"));
  const user = store.createUser({ email: "partial@example.com" });
  const ctx = store.ensureDefaultTenantForUser(user.id);

  const result = await meteredLlmCall({
    ctx,
    ledger: store,
    provider: createMockLlmProvider({
      status: "partial_failed",
      text: "partial text",
      errorCode: "llm.output_truncated"
    }),
    request: {
      taskKind: "test_mock",
      messages: [{ role: "user", content: "partial" }],
      model: "mock-metered",
      provider: "mock",
      projectId: null,
      chapterId: null,
      traceId: traceId("trace-partial")
    },
    clock: fixedClock("2026-06-03T10:00:00.000Z")
  });

  assert.equal(result.ok, false);
  assert.equal(result.errorCode, "llm.output_truncated");
  // 关键断言：业务结果失败，但 usage ledger 仍然记录 partial_failed。
  assert.equal(store.listUsageEvents(ctx)[0]?.status, "partial_failed");
});

// 这条测试守住最硬的计量原则：
// 如果模型已经返回，但 usage ledger 写不进去，本次 LLM 调用必须整体失败。
// 类比文件系统：数据写入完成但 journal commit 失败，不能假装事务成功。
test("usage ledger failure makes the LLM call fail", async () => {
  const store = new InMemoryBusinessStore(fixedClock("2026-06-03T10:00:00.000Z"));
  const user = store.createUser({ email: "ledger@example.com" });
  const ctx = store.ensureDefaultTenantForUser(user.id);
  // 测试钩子：下一次 append usage event 主动失败，模拟数据库/事务不可用。
  store.failNextUsageAppend = true;

  await assert.rejects(
    async () =>
      meteredLlmCall({
        ctx,
        ledger: store,
        provider: createMockLlmProvider({ text: "这段输出不能无账单放行" }),
        request: {
          taskKind: "test_mock",
          messages: [{ role: "user", content: "ledger failure" }],
          model: "mock-metered",
          provider: "mock",
          projectId: null,
          chapterId: null,
          traceId: traceId("trace-ledger-fail")
        },
        clock: fixedClock("2026-06-03T10:00:00.000Z")
      }),
    MeteringWriteError
  );
  // 关键断言：记账失败时不能留下半条流水，也不能把 LLM 结果交给上层继续使用。
  assert.equal(store.listUsageEvents(ctx).length, 0);
});
