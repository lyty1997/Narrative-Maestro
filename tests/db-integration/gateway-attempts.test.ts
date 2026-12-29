/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：用回环计数服务与真实 PostgreSQL 核验派发防重、重连和历史计价。
 */
import { fork } from "node:child_process";
import { once } from "node:events";
import { createServer, type ServerResponse } from "node:http";
import { afterEach, beforeEach, expect, it } from "vitest";
import { createUuidV7 as uuid } from "@narrative-maestro/shared";
import {
  computeCostMicrounits,
  createLlmGateway,
  replayGatewayCost,
  type FlashTariff
} from "@narrative-maestro/llm";
import { openAuthorFixture, type AuthorBook, type AuthorFixture } from "./author-fixture.ts";

const model = "deepseek-flash";
const old = "deepseek-v4-flash";
const flash: FlashTariff = {
  version: "dec16",
  calendar: { "2026-12-16": "regular", "2026-12-17": "regular" },
  peak: { inputPerToken: 2, cacheHitPerToken: 0.04, outputPerToken: 8 },
  standard: { inputPerToken: 1, cacheHitPerToken: 0.02, outputPerToken: 4 }
};
const usage = {
  prompt_tokens: 7,
  prompt_cache_hit_tokens: 2,
  prompt_cache_miss_tokens: 5,
  completion_tokens: 11,
  total_tokens: 18
};
const part = (content: string, end = false, actual = model) =>
  "data: " +
  JSON.stringify({
    model: actual,
    id: "receipt",
    choices: [{ index: 0, delta: { content }, finish_reason: end ? "stop" : null }],
    ...(end ? { usage } : {})
  }) +
  "\n\n";
const reject = (res: ServerResponse) => {
  res.writeHead(429, { "content-type": "application/json", "retry-after": "0" });
  res.end(JSON.stringify({ error: { type: "rate_limit_error", code: "request_not_accepted" } }));
};
const success = (res: ServerResponse) => {
  res.writeHead(200, { "content-type": "text/event-stream" });
  res.end(part("雾散", true) + "data: [DONE]\n\n");
};
let db: AuthorFixture, book: AuthorBook;
const observer = { onEvent: () => undefined };
const request = () => ({
  taskId: uuid(),
  traceId: uuid(),
  requestId: uuid(),
  taskKind: "writer_chapter_draft" as const,
  inputTokensEstimate: 7,
  maxOutputTokens: 48,
  messages: [{ role: "user" as const, content: "只作回放" }],
  model: old
});
const ctx = () => ({
  tenantId: book.tenantId,
  userId: book.userId,
  projectId: book.project,
  chapterId: null
});
let stop: (() => Promise<void>) | undefined;
beforeEach(async () => {
  db = await openAuthorFixture();
  book = await db.author();
});
afterEach(async () => {
  await stop?.();
  stop = undefined;
  await db.close();
});

async function lab(
  reply: (res: ServerResponse, count: number) => void,
  transport: "replay" | "default" | "injected" | "wrapper" = "replay"
) {
  let calls = 0;
  const server = createServer((req, res) => {
    req.resume();
    req.on("end", () => {
      calls++;
      reply(res, calls);
    });
  });
  await new Promise<void>((resolve, rejectListen) => {
    server.on("error", rejectListen);
    server.listen(0, "127.0.0.1", resolve);
  });
  stop = async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => {
      server.close(() => {
        resolve();
      });
    });
  };
  const addr = server.address();
  if (!addr || typeof addr === "string") throw new Error("无法读取回环端口");
  const baseUrl = "http://127.0.0.1:" + String(addr.port);
  const ids: string[] = [];
  let at = "2026-12-16T08:59:59+08:00";
  function gateway(tariff = flash, transaction = db.tx) {
    return createLlmGateway({
      config: {
        defaultModel: model,
        deepseek: {
          apiKey: "loopback-placeholder",
          ...(transport === "replay" ? { testReplay: "loopback-429" as const } : {}),
          ...(transport === "injected" ? { fetchImpl: fetch } : {}),
          ...(transport === "wrapper"
            ? { fetchImpl: (...args: Parameters<typeof fetch>) => fetch(...args) }
            : {}),
          baseUrl,
          contextLimits: { [model]: 10000, [old]: 10000 },
          timeoutMs: 2500
        }
      },
      metering: {
        withTenantTransaction: transaction,
        pricing: {},
        flashTariff: tariff,
        providerCostMultiplier: () => 1.25,
        clock: { now: () => new Date(at) },
        currency: "CNY"
      },
      sleep: () => {
        at = "2026-12-16T09:00:00+08:00";
        return Promise.resolve();
      },
      createCallId: () => {
        const id = uuid();
        ids.push(id);
        return id;
      }
    });
  }
  const read = async (i: number, as = book) => {
    const id = ids[i];
    if (!id) throw new Error("缺少尝试");
    return db.tx(as, async (tx) => {
      if (!tx.usage.gatewayAttempts) throw new Error("未接入");
      return tx.usage.gatewayAttempts.read(id);
    });
  };
  return {
    gateway,
    read,
    count: () => calls,
    port: addr.port,
    ids,
    nextDay: () => {
      at = "2026-12-17T00:01:00+08:00";
    }
  };
}

it("未受理后只重试一次，跨时段按物理调用锁价，重建连接、更换价格和重复调用不改变原账", async () => {
  const h = await lab((res, n) => {
    if (n === 1) reject(res);
    else success(res);
  });
  const r = request();
  const v = await h.gateway().callStream(ctx(), r, observer);
  expect(v.attempts).toMatchObject([
    { attemptNo: 1, outcome: "retriable_error", usageEventId: null },
    { attemptNo: 2, outcome: "succeeded", usageEventId: v.finalAttempt.usageEventId }
  ]);
  expect(h.count()).toBe(2);
  await db.close();
  db = await openAuthorFixture();
  expect(await h.read(0)).toMatchObject({
    requestId: r.requestId,
    taskId: r.taskId,
    rejection: "429_not_accepted",
    usage: null,
    band: "standard"
  });
  const receipt = await h.read(1);
  expect(receipt).toMatchObject({
    requestId: r.requestId,
    tariffVersion: "dec16",
    attemptNo: 2,
    band: "peak",
    rejection: null,
    usage: {
      taskId: r.taskId,
      modelRequested: old,
      modelUsed: model,
      inputTokens: 5,
      outputTokens: 11,
      cacheHitTokens: 2,
      costMicrounits: 123
    }
  });
  if (!receipt?.usage) throw new Error("缺少流水");
  h.nextDay();
  const changed = { ...flash, version: "dec17", standard: { ...flash.standard, outputPerToken: 18 } };
  expect(computeCostMicrounits(receipt.usage, changed.standard, 1.25)).not.toBe(123);
  await expect(h.gateway(changed).callStream(ctx(), r, observer)).rejects.toMatchObject({
    code: "llm.metering_write_failed"
  });
  expect(h.count()).toBe(2);
  expect(replayGatewayCost(receipt)).toBe(123);
  expect(await h.read(1)).toEqual(receipt);
  expect(await h.read(1, await db.author())).toBeNull();
  await expect(
    db.tx(book, async (tx) =>
      tx.usage.gatewayAttempts?.finish(receipt.callId, { usageId: receipt.usageId ?? "" })
    )
  ).rejects.toThrow();
  expect(
    await db.sql`select cost_microunits::int as amount from llm_usage_events where task_id=${r.taskId}`
  ).toEqual([{ amount: 123 }]);
  expect(
    await db.sql`select cost_consumed_microunits::int as amount from quota_monthly_buckets where user_id=${book.userId}`
  ).toEqual([{ amount: 123 }, { amount: 123 }]);
});

it.each([
  "首字前",
  "正文后",
  "取消",
  "裸限流",
  "缺用量",
  "响应型号冲突",
  "矛盾拒绝",
  "反序拒绝",
  "矛盾用量",
  "反序用量",
  "default",
  "injected",
  "wrapper"
] as const)("%s保留待核，重连不再外发", async (mode) => {
  const c = new AbortController();
  const h = await lab(
    (res) => {
      if (mode === "首字前") {
        res.destroy();
        return;
      }
      if (mode === "取消") {
        c.abort();
        res.destroy();
        return;
      }
      if (mode === "裸限流") {
        res.writeHead(429);
        res.end();
        return;
      }
      if (mode === "default" || mode === "injected" || mode === "wrapper") {
        reject(res);
        return;
      }
      if (mode === "矛盾拒绝" || mode === "反序拒绝") {
        res.writeHead(429, { "content-type": "application/json", "retry-after": "0" });
        res.end(
          mode === "矛盾拒绝"
            ? '{"error":{"type":"rate_limit_error","code":"other","\\u0063ode":"request_not_accepted"}}'
            : '{"error":{"type":"rate_limit_error","\\u0063ode":"request_not_accepted","code":"other"}}'
        );
        return;
      }
      res.writeHead(200, { "content-type": "text/event-stream" });
      if (mode === "矛盾用量" || mode === "反序用量") {
        const [first, last] = mode === "矛盾用量" ? ([64, 1] as const) : ([1, 64] as const);
        const frame = part("雾", true)
          .replace(
            '"completion_tokens":11',
            '"completion_tokens":' + String(first) + ',"\\u0063ompletion_tokens":' + String(last)
          )
          .replace('"total_tokens":18', '"total_tokens":' + String(usage.prompt_tokens + last));
        res.end(frame + "data: [DONE]\n\n");
      } else if (mode === "正文后") res.end(part("雾"));
      else if (mode === "缺用量") res.end(part("雾") + "data: [DONE]\n\n");
      else res.end(part("雾") + part("散", true, old) + "data: [DONE]\n\n");
    },
    mode === "default" || mode === "injected" || mode === "wrapper" ? mode : "replay"
  );
  const r = request();
  await expect(
    h.gateway().callStream(ctx(), r, observer, { executionSignal: c.signal })
  ).rejects.toMatchObject({ retryable: false });
  expect(h.count()).toBe(1);
  await db.close();
  db = await openAuthorFixture();
  expect(await h.read(0)).toMatchObject({
    requestId: r.requestId,
    usageId: null,
    usage: null,
    rejection: null
  });
  await expect(h.gateway().callStream(ctx(), r, observer)).rejects.toMatchObject({
    code: "llm.metering_write_failed"
  });
  expect(h.count()).toBe(1);
  expect(await db.sql`select id from llm_usage_events where task_id=${r.taskId}`).toHaveLength(0);
  expect(await db.sql`select id from quota_monthly_buckets where user_id=${book.userId}`).toHaveLength(0);
});
it("并发争用同一请求只允许一方派发，明确未受理最多两次", async () => {
  const h = await lab(reject);
  const r = request();
  const outcomes = await Promise.allSettled([
    h.gateway().callStream(ctx(), r, observer),
    h.gateway().callStream(ctx(), r, observer)
  ]);
  expect(outcomes.map((o) => o.status)).toEqual(["rejected", "rejected"]);
  expect(h.count()).toBe(2);
  expect(await db.sql`select id from llm_usage_events where task_id=${r.taskId}`).toHaveLength(0);
});
it("跨租户、无价、未覆盖日期或未知别名拒绝派发", async () => {
  const h = await lab(success);
  const other = await db.author();
  await expect(
    h.gateway().callStream({ ...ctx(), projectId: other.project }, request(), observer)
  ).rejects.toThrow();
  await expect(
    h.gateway({ ...flash, calendar: {} }).callStream(ctx(), request(), observer)
  ).rejects.toThrow();
  await expect(h.gateway().callStream(ctx(), { ...request(), model: "flash" }, observer)).rejects.toThrow();
  expect(h.count()).toBe(0);
});

it.each([true, false])("12 个选择帧，用量同帧 %s，计一次且回读相同文本和原价", async (together) => {
  const tariff = { ...flash, standard: { ...flash.standard } };
  const h = await lab((res) => {
    tariff.standard.outputPerToken = 18;
    res.writeHead(200, { "content-type": "text/event-stream" });
    for (const c of "雾港来信写明潮汐时刻表") res.write(part(c));
    const frames = together
      ? [{ choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage }]
      : [{ choices: [{ index: 0, delta: {}, finish_reason: "stop" }] }, { choices: [], usage }];
    for (const frame of frames)
      res.write("data: " + JSON.stringify({ id: "receipt", model, ...frame }) + "\n\n");
    res.end("data: [DONE]\n\n");
  });
  const result = await h.gateway(tariff).callStream(ctx(), request(), observer);
  expect(result.content).toBe("雾港来信写明潮汐时刻表");
  expect(result.usageEventIds).toHaveLength(1);
  expect(await h.read(0)).toMatchObject({
    usageId: result.usageEventIds[0],
    usage: { inputTokens: 5, cacheHitTokens: 2, outputTokens: 11, costMicrounits: 61 }
  });
  expect(h.count()).toBe(1);
});
it("已产生响应但结算事务失败，流水、双月累计回滚且原登记待核", async () => {
  const h = await lab(success);
  const r = request();
  let n = 0;
  const gateway = h.gateway(flash, (owner, run) =>
    db.tx(owner, async (t) => {
      const v = await run(t);
      if (++n === 2) throw new Error("模拟结算提交失败");
      return v;
    })
  );
  await expect(gateway.callStream(ctx(), r, observer)).rejects.toMatchObject({
    code: "llm.metering_write_failed",
    usageEventIds: []
  });
  expect(n).toBe(2);
  expect(await h.read(0)).toMatchObject({ usageId: null, rejection: null });
  await expect(h.gateway().callStream(ctx(), r, observer)).rejects.toThrow();
  expect(h.count()).toBe(1);
  expect(await db.sql`select id from quota_monthly_buckets where user_id=${book.userId}`).toHaveLength(0);
  expect(await db.sql`select id from llm_usage_events where task_id=${r.taskId}`).toHaveLength(0);
});
it("明确中断仍结算已知用量，保留实际响应旧名，禁止再发", async () => {
  const h = await lab((res) => {
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.end(part("雾", true, old).replace('"stop"', '"aborted"') + "data: [DONE]\n\n");
  });
  await expect(h.gateway().callStream(ctx(), { ...request(), model }, observer)).rejects.toMatchObject({
    code: "llm.provider_error",
    retryable: false,
    attempts: [{ outcome: "partial_failed", model: old }]
  });
  expect(h.count()).toBe(1);
  expect(await h.read(0)).toMatchObject({
    modelRequested: model,
    usage: { modelUsed: old, status: "partial_failed", costMicrounits: 61 }
  });
});
it("独立进程收到首字前崩溃，只凭逻辑请求 ID 可找回待核调用且不得重发", async () => {
  const r = request();
  const h = await lab((res, n) => {
    if (n === 1) child.kill();
    else success(res);
  });
  const child = fork(new URL("./fixtures/gateway-child.ts", import.meta.url), [], {
    execArgv: ["--experimental-transform-types"],
    env: {
      NODE_ENV: "test",
      APP_DATABASE_URL: process.env["APP_DATABASE_URL"],
      SYSTEM_DATABASE_URL: process.env["SYSTEM_DATABASE_URL"],
      DB_MAX_CONNECTIONS: "2"
    }
  });
  try {
    const exit = once(child, "exit");
    child.send({
      port: h.port,
      tenantId: book.tenantId,
      userId: book.userId,
      projectId: book.project,
      taskId: r.taskId,
      traceId: r.traceId,
      requestId: r.requestId
    });
    await exit;
    expect(h.count()).toBe(1);
    const history = await db.tx(book, async (tx) => tx.usage.gatewayAttempts?.listByRequest(r.requestId));
    expect(history).toMatchObject([{ taskId: r.taskId, attemptNo: 1, usageId: null, rejection: null }]);
    await expect(h.gateway().callStream(ctx(), r, observer)).rejects.toMatchObject({
      code: "llm.metering_write_failed"
    });
    expect(h.count()).toBe(1);
  } finally {
    if (child.exitCode === null && !child.killed) child.kill();
  }
}, 20000);
