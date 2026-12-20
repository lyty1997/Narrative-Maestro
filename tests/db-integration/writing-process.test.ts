/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：暂停和恢复真正的 Worker 进程，比较同一任务的物理调用和持久结果。
 */

import { fork } from "node:child_process";
import { once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
import { afterEach, beforeEach, expect, it } from "vitest";
import type { WritingJob } from "@narrative-maestro/core";
import { candidate, proposalFixture, queuedBook } from "./writer-proposal-fixture.ts";

type Mode = "before" | "during" | "after" | "normal" | "disconnect" | "cost";
const workers = new Set<ReturnType<typeof startChild>>();
function startChild(job: WritingJob, mode: Mode) {
  const child = fork(new URL("./fixtures/writing-child.ts", import.meta.url), [], {
    execArgv: ["--experimental-transform-types"],
    env: {
      NODE_ENV: "test",
      APP_DATABASE_URL: process.env["APP_DATABASE_URL"],
      SYSTEM_DATABASE_URL: process.env["SYSTEM_DATABASE_URL"],
      VALKEY_URL: process.env["VALKEY_URL"],
      DB_MAX_CONNECTIONS: "2"
    }
  });
  const done = once(child, "exit");
  let calls = 0;
  const blocked = new Promise<void>((resolve) =>
    child.on("message", (m: unknown) => {
      if (m === "called") calls++;
      if (m === "blocked") resolve();
    })
  );
  child.send({ job, mode });
  return {
    get calls() {
      return calls;
    },
    pause: () => child.kill("SIGSTOP"),
    async stop() {
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
      await done;
    },
    async barrier() {
      await Promise.race([
        blocked,
        done.then(() => {
          throw new Error("未到达屏障，执行进程提前退出");
        })
      ]);
    },
    resume() {
      child.kill("SIGCONT");
      child.send("resume");
    },
    async finish() {
      expect(await done).toEqual([0, null]);
      return calls;
    }
  };
}
function start(job: WritingJob, mode: Mode) {
  const worker = startChild(job, mode);
  workers.add(worker);
  return worker;
}
let f: Awaited<ReturnType<typeof proposalFixture>>;
beforeEach(async () => {
  f = await proposalFixture();
});
afterEach(async () => {
  try {
    await Promise.all([...workers].map((w) => w.stop()));
  } finally {
    workers.clear();
    await f.close();
  }
});

it.each(["disconnect", "cost"] as const)(
  "独立进程 %s 未取得可结算凭据。重启后核对原尝试，无二次外发或计费",
  async (mode) => {
    const b = await queuedBook(f);
    expect(await start(b.job, mode).finish()).toBe(1);
    const previous = await b.attempts();
    expect(previous).toMatchObject([
      { generation: 1, attempt_no: 1, usage_id: null, unexecuted_receipt: null }
    ]);
    expect(await start(b.job, "normal").finish()).toBe(0);
    expect(await b.state()).toMatchObject({ status: "outcome_unknown", generation: 1, resultText: null });
    expect(await b.attempts()).toEqual(previous);
    expect(await b.usage()).toHaveLength(0);
  },
  30000
);

it("真实续租与失权接手，分别暂停在外发前、已外发与已计量三处，原执行者复活不能抢写", async () => {
  const a = await queuedBook(f),
    b = await queuedBook(f),
    c = await queuedBook(f),
    d = await queuedBook(f);
  const safe = start(a.job, "before");
  const sent = start(b.job, "during");
  const paid = start(c.job, "after");
  const healthy = start(d.job, "during");
  await Promise.all([safe.barrier(), sent.barrier(), paid.barrier(), healthy.barrier()]);
  for (const old of [safe, sent, paid]) expect(old.pause()).toBe(true);
  const stopped = Date.now();
  const deadline = async () => Date.parse((await d.tasks())[0]?.lease_expires_at ?? "");
  const first = await deadline();
  expect(first).toBeGreaterThan(stopped);
  expect([safe.calls, sent.calls, paid.calls, healthy.calls]).toEqual([0, 1, 1, 1]);
  expect(await a.attempts()).toHaveLength(0);
  const pending = await b.attempts(),
    settled = await c.attempts();
  expect(pending).toMatchObject([{ usage_id: null }]);
  expect(settled[0]?.usage_id).toBeTruthy();
  const before = await b.usage(),
    after = await c.usage();
  const cost = () =>
    f.sql`select * from quota_monthly_buckets where tenant_id in (${b.w.tenantId},${c.w.tenantId}) order by id`;
  const amounts = await cost();
  // 观测至少一次真实续租，再由另一进程竞争。时间只用于等待，判定以库中租期和最终副作用为准。
  await expect
    .poll(async () => (await deadline()) > first, {
      interval: 300,
      timeout: 16000
    })
    .toBe(true);
  expect(await start(d.job, "normal").finish()).toBe(0);
  await delay(Math.max(0, stopped + 31500 - Date.now()));
  expect(await d.state()).toMatchObject({ live: true, status: "running" });
  healthy.resume();
  expect(await healthy.finish()).toBe(1);
  expect(await d.usage()).toHaveLength(1);
  expect(await d.state()).toMatchObject({ status: "ready", generation: 1, resultText: candidate });
  expect(await Promise.all([a, b, c].map((item) => start(item.job, "normal").finish()))).toEqual([1, 0, 0]);
  expect(await a.state()).toMatchObject({ status: "ready", generation: 2, resultText: candidate });
  expect(await b.state()).toMatchObject({ status: "outcome_unknown", generation: 1, resultText: null });
  expect(await c.state()).toMatchObject({ status: "failed", generation: 1, resultText: null });
  const terminal = await Promise.all([a.tasks(), b.tasks(), c.tasks()]);
  for (const old of [safe, sent, paid]) old.resume();
  expect(await Promise.all([safe.finish(), sent.finish(), paid.finish()])).toEqual([0, 1, 1]);
  expect(await Promise.all([a.tasks(), b.tasks(), c.tasks()])).toEqual(terminal);
  expect(await a.attempts()).toMatchObject([
    { generation: 2, writer_task_id: a.job.writerTaskId, attempt_no: 1 }
  ]);
  expect(await a.usage()).toHaveLength(1);
  expect(await b.attempts()).toEqual(pending);
  expect(await b.usage()).toEqual(before);
  expect(await c.attempts()).toEqual(settled);
  expect(await c.usage()).toEqual(after);
  for (const book of [a, b, c, d]) {
    const response = await f.request(book.w, book.w.p + "/director/writings/" + book.id);
    expect(response).toMatchObject({ status: 200, cache: "no-store" });
    if (book === a || book === d)
      expect(response.body).toMatchObject({ data: { usage_mode: "apply", text: candidate } });
    else {
      expect(response.body).toMatchObject({
        data: { usage_mode: "none", status: book === b ? "outcome_unknown" : "failed" }
      });
      expect(JSON.stringify(response.body)).not.toMatch(/"text"|三声钟响|天明/u);
    }
  }
  expect(await cost()).toEqual(amounts);
}, 85000);
