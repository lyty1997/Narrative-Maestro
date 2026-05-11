import assert from "node:assert/strict";
import test from "node:test";
import {
  InMemoryBusinessStore,
  MeteringWriteError,
  createMockLlmProvider,
  meteredLlmCall,
  traceId
} from "../../packages/core/src/index.ts";

function fixedClock(iso: string): () => Date {
  return () => new Date(iso);
}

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

  assert.equal(store.getProject(aliceCtx, project.id)?.title, "第一本书");
  assert.equal(store.getProject(bobCtx, project.id), null);
  assert.equal(store.getChapter(aliceCtx, chapter.id)?.title, "第一章");
  assert.equal(store.getChapter(bobCtx, chapter.id), null);
  assert.deepEqual(store.listChapters(bobCtx, project.id), []);
});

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
  assert.equal(events.length, 1);
  assert.equal(events[0]?.taskKind, "test_mock");
  assert.equal(events[0]?.periodMonth, "2026-05-01");
  assert.equal(events[0]?.status, "succeeded");

  const userBucket = store.getMonthlyBucket(ctx, "user", "2026-05-01");
  const projectBucket = store.getMonthlyBucket(ctx, "project", "2026-05-01", project.id);
  assert.equal(userBucket?.inputTokensConsumed, events[0]?.usage.inputTokens);
  assert.equal(projectBucket?.outputTokensConsumed, events[0]?.usage.outputTokens);
});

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

  assert.equal(store.listUsageEvents(ctx).length, 2);
  assert.notEqual(store.getMonthlyBucket(ctx, "user", "2026-05-01"), null);
  assert.notEqual(store.getMonthlyBucket(ctx, "user", "2026-06-01"), null);
});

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
  assert.equal(store.listUsageEvents(ctx)[0]?.status, "partial_failed");
});

test("usage ledger failure makes the LLM call fail", async () => {
  const store = new InMemoryBusinessStore(fixedClock("2026-06-03T10:00:00.000Z"));
  const user = store.createUser({ email: "ledger@example.com" });
  const ctx = store.ensureDefaultTenantForUser(user.id);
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
  assert.equal(store.listUsageEvents(ctx).length, 0);
});
