/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：核对模拟外呼的执行代次、先行预留、待核回执和终态副作用。
 */

import { afterEach, beforeEach, expect, it } from "vitest";
import { setTimeout as delay } from "node:timers/promises";
import { createUuidV7 as uuid } from "@narrative-maestro/shared";
import { reconcileWriting, createWritingScan, executeWriting } from "@narrative-maestro/core";
import { LlmProviderError } from "@narrative-maestro/llm";
import { candidate, proposalFixture, queuedBook } from "./writer-proposal-fixture.ts";
import { createBarrier } from "./director-fakes.ts";
import { observe } from "./cli-lock-wait.ts";

let f: Awaited<ReturnType<typeof proposalFixture>>;
beforeEach(async () => {
  f = await proposalFixture();
});
afterEach(async () => {
  await f.close();
});

it("等候认领行锁时停机，放行后仍排队且可被新进程立即处理", async () => {
  const b = await queuedBook(f);
  const stop = new AbortController();
  let run: Promise<void> | undefined;
  try {
    await f.appSql.begin(async (tx) => {
      await tx`select set_config('app.tenant_id',${b.job.tenantId},true),set_config('app.user_id',${b.job.userId},true)`;
      await tx`select id from director_writings where id=${b.id} for update`;
      run = executeWriting(f.runtime(), b.job, stop.signal);
      await observe(tx);
      stop.abort();
    });
  } finally {
    stop.abort();
    await run;
  }
  expect(await b.state()).toMatchObject({ generation: 0, status: "queued", live: false });
  expect(f.calls).toHaveLength(0);
  await f.run(b.job);
  expect(await b.state()).toMatchObject({ generation: 1, status: "ready" });
});

it("先登记再外呼，持有期间不重复领取。交回一次并保留计量月份，不写章、不审核", async () => {
  const b = await queuedBook(f);
  const barrier = createBarrier();
  let now = new Date("2026-10-31T15:59:59Z");
  const active = f.run(b.job, { clock: () => now, provider: () => barrier.wait().then(() => ({})) });
  try {
    await Promise.race([barrier.entered, active]);
    expect(f.calls).toHaveLength(1);
    expect(await b.state()).toMatchObject({ generation: 1, status: "running", live: true, resultText: null });
    expect(await b.attempts()).toMatchObject([
      { attempt_no: 1, call_id: f.calls[0]?.callId, period: "2026-10-01", price: 0, usage_id: null }
    ]);
    expect(await b.usage()).toHaveLength(0);
    await f.run(b.job);
    now = new Date("2026-10-31T16:01:00Z");
  } finally {
    barrier.release();
    await active;
  }
  await f.run(b.job);
  expect(f.calls).toHaveLength(1);
  expect(f.calls[0]).toMatchObject({ taskKind: "writer_proposal", taskId: b.job.writerTaskId });
  expect(JSON.stringify(f.calls[0]?.messages)).toContain("让守门人守到天明");
  expect(await b.state()).toMatchObject({
    status: "ready",
    generation: 1,
    resultText: candidate,
    live: false
  });
  const usage = await b.usage();
  expect(usage).toMatchObject([
    {
      callId: f.calls[0]?.callId,
      periodMonth: "2026-10-01",
      costMicrounits: 0,
      inputTokens: 26,
      outputTokens: 12
    }
  ]);
  expect(await b.attempts()).toMatchObject([{ usage_id: usage[0]?.id, finish_reason: "stop" }]);
  expect((await b.events()).map((e) => e.kind).sort()).toEqual([
    "agent.task_completed",
    "agent.task_started",
    "llm.stream_completed"
  ]);
  expect(
    await f.sql`select status,draft_content_temp,git_ref from chapters where id=${b.chapter}`
  ).toMatchObject([{ status: "BACKLOG", draft_content_temp: null, git_ref: null }]);
  expect(await f.sql`select id from review_reports where chapter_id=${b.chapter}`).toHaveLength(0);
});

const offline = () =>
  Promise.reject(new LlmProviderError("首字前断线", { code: "llm.network_error", retryable: true }));
it("首字前断线不证明免费。核对无回应或回执错配保留原尝试，只有确证未受理可以同一任务继续", async () => {
  const b = await queuedBook(f);
  await f.run(b.job, { provider: offline });
  const [a] = await b.attempts();
  expect(a).toBeDefined();
  expect(await b.state()).toMatchObject({
    status: "outcome_unknown",
    resultText: null,
    failureCode: "llm.network_error"
  });
  await f.run(b.job);
  expect(await reconcileWriting(f.tx, b.job, () => Promise.resolve(null))).toBe(false);
  expect(
    await reconcileWriting(f.tx, b.job, (id) =>
      Promise.resolve({ ...id, callId: uuid(), outcome: "never_accepted", receiptId: uuid() })
    )
  ).toBe(false);
  expect(
    await reconcileWriting(f.tx, b.job, (id) =>
      Promise.resolve({ ...id, outcome: "not_found", receiptId: uuid() })
    )
  ).toBe(false);
  expect(await b.attempts()).toEqual([a]);
  expect(await b.usage()).toEqual([]);
  expect(f.calls).toHaveLength(1);
  const receiptId = uuid();
  const reconcile = () =>
    reconcileWriting(f.tx, b.job, (id) => Promise.resolve({ ...id, outcome: "never_accepted", receiptId }));
  expect((await Promise.all([reconcile(), reconcile()])).sort()).toEqual([false, true]);
  expect(await b.state()).toMatchObject({ status: "queued", generation: 1 });
  await delay(1020);
  await f.run(b.job);
  expect(f.calls.map((c) => c.taskId)).toEqual([b.job.writerTaskId, b.job.writerTaskId]);
  expect(f.calls[1]?.callId).not.toBe(a?.call_id);
  expect(await b.state()).toMatchObject({ status: "ready", generation: 2, resultText: candidate });
  expect(await b.attempts()).toMatchObject([
    { call_id: a?.call_id, attempt_no: 1, unexecuted_receipt: receiptId, usage_id: null },
    { call_id: f.calls[1]?.callId, attempt_no: 2, unexecuted_receipt: null }
  ]);
  expect(await b.usage()).toHaveLength(1);
  expect((await b.events()).filter((e) => e.kind === "agent.task_started")).toHaveLength(1);
});

it("计量终态超出预留，流水与两级月度累计回滚，待核的正文和费用不能再写", async () => {
  const b = await queuedBook(f);
  const buckets = () =>
    f.sql`select * from quota_monthly_buckets where tenant_id=${b.w.tenantId} order by id`;
  const before = await buckets();
  await f.run(b.job, {
    provider: () =>
      Promise.resolve({
        usage: { inputTokens: 1, outputTokens: 20000, cacheHitTokens: 0, cacheCreationTokens: 0 }
      })
  });
  expect(await b.state()).toMatchObject({
    status: "outcome_unknown",
    failureCode: "llm.metering_write_failed",
    resultText: null
  });
  await f.run(b.job);
  expect(await buckets()).toEqual(before);
  expect(await b.usage()).toEqual([]);
  expect(await b.attempts()).toMatchObject([{ usage_id: null, unexecuted_receipt: null }]);
  expect(f.calls).toHaveLength(1);
});

it("外呼登记前稿件变化或跨作者认领都不会进入网关", async () => {
  const b = await queuedBook(f);
  const other = await f.author();
  await f.run({ ...b.job, tenantId: other.tenantId, userId: other.userId });
  expect(await b.state()).toMatchObject({ status: "queued", generation: 0 });
  await f.run(b.job, {
    beforeProvider: async () => {
      expect((await b.edit("我先写完了")).status).toBe(200);
    }
  });
  expect(await b.state()).toMatchObject({ status: "superseded", resultText: null });
  expect(await b.attempts()).toEqual([]);
  expect(f.calls).toHaveLength(0);
});

it("维护端只能分页看到原任务身份。删章、待核和交回后不再调度，也没有读写业务表的权限", async () => {
  const b = await queuedBook(f),
    other = await queuedBook(f);
  const scan = createWritingScan({ system: f.sql });
  const page = () => scan(null, 500);
  const find = async () => (await page()).find((job) => job.writerTaskId === b.job.writerTaskId);
  expect(await find()).toEqual(b.job);
  expect((await scan(b.job.writerTaskId, 10)).every((job) => job.writerTaskId > b.job.writerTaskId)).toBe(
    true
  );
  await expect(f.sql`select result_text from director_writings where false`).rejects.toMatchObject({
    code: "42501"
  });
  await expect(f.sql`select * from writing_attempts where false`).rejects.toMatchObject({ code: "42501" });
  await expect(f.appSql`select * from pending_writing_jobs`).rejects.toMatchObject({ code: "42501" });
  await f.sql`update chapters set deleted_at=now() where id=${other.chapter}`;
  expect((await page()).some((job) => job.writerTaskId === other.job.writerTaskId)).toBe(false);
  await f.run(b.job, { provider: offline });
  expect(await find()).toBeUndefined();
  const ready = await queuedBook(f);
  await f.run(ready.job);
  expect(await ready.state()).toMatchObject({ status: "ready" });
  expect((await page()).some((job) => job.writerTaskId === ready.job.writerTaskId)).toBe(false);
});

it("预留月份来自发起作者时区", async () => {
  const b = await queuedBook(f);
  await f.sql`update users set timezone='America/New_York' where id=${b.job.userId}`;
  await f.run(b.job, { clock: () => new Date("2026-11-01T00:00:00Z") });
  expect(await b.attempts()).toMatchObject([{ period: "2026-10-01" }]);
  expect(await b.usage()).toMatchObject([{ periodMonth: "2026-10-01" }]);
});

it.each(["记账失败", "返回了正文", "收到终态没有正文"])(
  "即使适配器错误给出未执行回执，%s 后也不可放开第二次外呼",
  async (kind) => {
    const b = await queuedBook(f);
    await f.run(b.job, {
      provider: () =>
        Promise.resolve(
          kind === "记账失败"
            ? { usage: { inputTokens: 10, outputTokens: 19000, cacheHitTokens: 0, cacheCreationTokens: 0 } }
            : { model: "不相符的模型", content: kind === "收到终态没有正文" ? "" : "门开了一条缝" }
        )
    });
    expect(await b.state()).toMatchObject({ status: "outcome_unknown", resultText: null });
    expect(
      await reconcileWriting(f.tx, b.job, (id) =>
        Promise.resolve({ ...id, outcome: "never_accepted", receiptId: uuid() })
      )
    ).toBe(false);
    await f.run(b.job);
    expect(f.calls).toHaveLength(1);
    expect(await b.attempts()).toMatchObject([{ unexecuted_receipt: null, usage_id: null }]);
    expect(await b.state()).toMatchObject({ status: "outcome_unknown", resultText: null });
  }
);
it("原会话已经不可见时不会反复扫描无法认领的委托", async () => {
  const b = await queuedBook(f);
  const scan = createWritingScan({ system: f.sql });
  await f.sql`update conversations set deleted_at=clock_timestamp() where project_id=${b.w.project}`;
  expect(await b.state()).toBeNull();
  expect((await scan(null, 100)).some((job) => job.writerTaskId === b.job.writerTaskId)).toBe(false);
});

it("即使已入账，旧代次也不能冒领续租或交回正文，终态禁止改写", async () => {
  const b = await queuedBook(f);
  const end = createBarrier();
  const running = f.run(b.job, { afterMeter: () => end.wait() });
  try {
    await Promise.race([end.entered, running]);
    expect(await b.usage()).toHaveLength(1);
    const owner = { writerTaskId: b.job.writerTaskId, generation: 0 };
    const renewed = await f.tx(b.job, (db) => db.writingAttempts.renew(owner));
    const written = await f.tx(b.job, (db) =>
      db.writingAttempts.finish(owner, { status: "ready", failureCode: null, text: "旧进程" })
    );
    expect([renewed, written]).toEqual([false, false]);
    expect(await b.state()).toMatchObject({ status: "running", generation: 1, resultText: null });
  } finally {
    end.release();
    await running;
  }
  await expect(
    f.appSql.begin(async (tx) => {
      await tx`select set_config('app.tenant_id',${b.job.tenantId},true),set_config('app.user_id',${b.job.userId},true)`;
      await tx`update director_writings set result_text='伪造' where id=${b.id}`;
    })
  ).rejects.toMatchObject({ code: "23514" });
  expect(await b.state()).toMatchObject({ status: "ready", generation: 1, resultText: candidate });
  expect((await b.events()).filter((e) => e.kind === "agent.task_completed")).toHaveLength(1);
});

it("两次均确证未受理也不产生第三次尝试，原回执永久保留", async () => {
  const b = await queuedBook(f);
  for (let n = 1; n <= 2; n++) {
    await f.run(b.job, { provider: offline });
    expect(await b.state()).toMatchObject({ status: "outcome_unknown" });
    expect(
      await reconcileWriting(f.tx, b.job, (id) =>
        Promise.resolve({ ...id, receiptId: uuid(), outcome: "never_accepted" })
      )
    ).toBe(true);
    if (n === 1) await delay(1050);
  }
  await f.run(b.job);
  expect(f.calls).toHaveLength(2);
  expect((await b.attempts()).filter((x) => x.unexecuted_receipt !== null)).toHaveLength(2);
  expect(await b.state()).toMatchObject({ status: "failed", generation: 2, resultText: null });
  expect(await b.usage()).toHaveLength(0);
  expect((await b.events()).filter((e) => e.kind === "agent.task_failed")).toHaveLength(1);
});
