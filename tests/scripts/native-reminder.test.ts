/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：用受控时钟分开验证提醒、重查、本人点击、断网和关闭后迟到结果。
 */

import { afterEach, beforeEach, it, expect, vi } from "vitest";
import { createUuidV7 as uuid, type CliRenewActive } from "@narrative-maestro/shared";
import { Reminder, type Notice, type Decision } from "../../scripts/native/reminder.ts";
import type { Checked, Confirmation } from "../../scripts/native/renewal.ts";

const at = (time: string) => "2026-12-22T" + time + ":00.000Z";
const set = (time: string) => vi.setSystemTime(at(time));
beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  set("10:00");
});
afterEach(() => {
  vi.useRealTimers();
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}
function sample(title?: string, seen = new Set<number>()) {
  const active = {
    binding: { session_id: uuid(), device_name: "隔离电脑", assistant: "antigravity", mode: "independent" },
    grant_id: uuid(),
    expires_at: at("11:00")
  } as const;
  let value: CliRenewActive = title
    ? { ...active, scope: "project", title }
    : { ...active, scope: "catalog" };
  const events: (Notice | undefined)[] = [];
  const reads: number[] = [],
    confirmations: AbortSignal[] = [],
    deadlines: string[] = [];
  let respond: (choice: Decision) => void = () => undefined;
  let online = true,
    ended = false;
  let check: (signal: AbortSignal) => Promise<Checked> = () =>
    Promise.resolve(!online ? "unknown" : ended ? "ended" : value);
  let approve: (signal: AbortSignal) => Promise<Confirmation> = () => Promise.resolve("web");
  const task = new Reminder(value.expires_at, {
    channel: (signal) => ({
      status: () => {
        reads.push(Date.now());
        return check(signal);
      },
      continueAfterClick: (current, request) => {
        expect(request).toBe(signal);
        confirmations.push(signal);
        expect(current).toEqual(value);
        return approve(signal);
      }
    }),
    claim(mark) {
      if (seen.has(mark)) return false;
      seen.add(mark);
      return true;
    },
    deadline(until) {
      deadlines.push(until);
    },
    display(view, fn) {
      events.push(view);
      respond = fn;
    },
    failed() {
      throw new Error("意外调度故障");
    }
  });
  return {
    task,
    reads,
    events,
    confirmations,
    deadlines,
    offers: () => events.filter((x) => x?.kind === "offer").length,
    view: () => events.at(-1),
    get current() {
      return value;
    },
    get click() {
      return respond;
    },
    bound(until: string) {
      value = { ...value, expires_at: at(until) };
    },
    changed(next: CliRenewActive) {
      value = next;
    },
    online(state: boolean) {
      online = state;
    },
    end() {
      ended = true;
    },
    check(fn: typeof check) {
      check = fn;
    },
    approve(fn: typeof approve) {
      approve = fn;
    },
    async tick(wake = false) {
      task.tick(wake);
      await task.settle();
    },
    async choose(choice: Decision) {
      respond(choice);
      await task.settle();
    }
  };
}
async function walk(until: string, ...books: ReturnType<typeof sample>[]) {
  const stop = Date.parse(at(until));
  for (;;) {
    for (const book of books) await book.tick();
    if (Date.now() >= stop) break;
    vi.setSystemTime(Math.min(stop, Date.now() + 5000));
  }
}
it("三份协作分别计时，10:50 只写乙，11:46 本人确认，12:41 再次提醒", async () => {
  const a = sample("甲"),
    b = sample("乙"),
    catalog = sample();
  await walk("10:50", a, b, catalog);
  b.bound("11:50");
  await walk("10:54", a, b, catalog);
  for (const book of [a, b, catalog]) expect(book.events).toHaveLength(0);
  await walk("10:55", a, b, catalog);
  expect([a.offers(), b.offers(), catalog.offers()]).toEqual([1, 0, 1]);
  expect(JSON.stringify(a.view())).not.toContain("甲");
  await a.choose("dismiss");
  await catalog.choose("open");
  expect(catalog.view()).toMatchObject({ kind: "review", current: { scope: "catalog" } });
  await catalog.choose("dismiss");
  a.end();
  catalog.end();
  await walk("11:00", a, b, catalog);
  expect([a.task.done, b.task.done, catalog.task.done]).toEqual([true, false, true]);
  expect([a.offers(), catalog.offers()]).toEqual([1, 1]);
  await walk("11:45", b);
  expect(b.offers()).toBe(1);
  for (let i = 1; i < b.reads.length; i++)
    expect((b.reads[i] ?? 0) - (b.reads[i - 1] ?? 0)).toBeLessThanOrEqual(60000);
  const count = b.reads.length;
  await b.choose("continue");
  expect(b.confirmations).toHaveLength(0);
  set("11:46");
  await b.choose("open");
  expect(b.reads.length).toBe(count + 1);
  expect(b.view()).toMatchObject({ kind: "review", current: { scope: "project", title: "乙" } });
  b.approve(() => {
    b.bound("12:46");
    return Promise.resolve({ updated: true, expires_at: b.current.expires_at });
  });
  const reply = b.click;
  await b.choose("continue");
  reply("continue");
  expect(b.confirmations.length).toBe(1);
  expect(b.view()).toMatchObject({ kind: "updated", until: Date.parse(at("12:46")) });
  await walk("12:41", b);
  expect(b.offers()).toBe(2);
  await b.choose("dismiss");
  await walk("12:46", b);
  expect(b.task.done).toBe(true);
  expect(b.confirmations.length).toBe(1);
});
it("用户拒绝或没有本人验证只回网页，不沿同一截止点重发", async () => {
  const a = sample("甲");
  set("10:56");
  await a.tick();
  await a.choose("open");
  await a.choose("continue");
  expect(a.view()?.kind).toBe("web");
  await a.choose("continue");
  await a.choose("dismiss");
  await walk("11:00", a);
  expect(a.confirmations).toHaveLength(1);
  expect(a.offers()).toBe(1);
  expect(a.task.done).toBe(true);
});
it("网页在打开前已延长，旧按钮失效。换授权和原登录失效立即收回", async () => {
  const a = sample("原书"),
    b = sample();
  set("10:55");
  await a.tick();
  await b.tick();
  const old = a.click;
  a.bound("11:55");
  await a.choose("open");
  expect(a.view()).toBeUndefined();
  old("continue");
  expect(a.confirmations.length).toBe(0);
  b.end();
  await b.choose("open");
  expect(b.task.revoked).toBe(true);
  await walk("11:50", a);
  expect(a.offers()).toBe(2);
  a.changed({ ...a.current, grant_id: uuid() });
  await a.choose("open");
  expect(a.task.revoked).toBe(true);
  expect(a.view()).toBeUndefined();
});
it("失联只显示未知，逐步退避，到期退出。唤醒跨过截止点先查是否网页已延长", async () => {
  const a = sample("甲"),
    b = sample("乙"),
    c = sample();
  set("10:55");
  await a.tick();
  await b.tick();
  await c.tick();
  a.online(false);
  await a.choose("open");
  expect(a.view()?.kind).toBe("unknown");
  const start = Date.now();
  for (const delta of [4999, 5000, 14999, 15000, 35000, 75000]) {
    vi.setSystemTime(start + delta);
    await a.tick();
  }
  expect(a.reads.slice(2).map((t) => t - start)).toEqual([5000, 15000, 35000, 75000]);
  b.bound("11:50");
  c.end();
  set("11:01");
  for (const book of [a, b, c]) await book.tick(true);
  expect([a.task.done, b.task.done, c.task.done]).toEqual([true, false, true]);
  expect(a.task.revoked).toBe(false);
  expect(b.view()).toBeUndefined();
  expect(a.confirmations).toHaveLength(0);
  expect(a.reads.at(-1)).toBe(start + 75000);
  await walk("11:45", b);
  expect(b.offers()).toBe(2);
});
it("关闭、撤权和原进程结束都会停止本人验证，迟到成功不显示", async () => {
  for (const reason of ["close", "revoke", "end", "wake"]) {
    const a = sample("甲");
    set("10:56");
    await a.tick();
    await a.choose("open");
    const result = deferred<Confirmation>();
    a.approve(() => result.promise);
    a.click("continue");
    const sig = a.confirmations[0];
    expect(sig?.aborted).toBe(false);
    if (reason === "close") a.click("dismiss");
    if (reason === "end") a.task.end();
    if (reason === "revoke") {
      a.end();
      set("10:57");
      a.task.tick();
      await Promise.resolve();
    }
    if (reason === "wake") a.task.tick(true);
    expect(sig?.aborted).toBe(true);
    result.resolve({ updated: true, expires_at: at("11:56") });
    await a.task.settle();
    expect(a.events.some((e) => e?.kind === "updated")).toBe(false);
    a.task.end();
    expect(a.view()).toBeUndefined();
  }
});
it("重新启动和同时发现同一授权只提醒一次。再次点击之前的查询不能让旧书回到窗口", async () => {
  const seen = new Set<number>(),
    a = sample("甲", seen),
    b = sample("甲", seen),
    c = sample("甲", seen);
  b.changed(a.current);
  c.changed(a.current);
  set("10:56");
  await Promise.all([a.tick(), b.tick()]);
  expect(a.offers() + b.offers()).toBe(1);
  const old = deferred<Checked>();
  a.check(() => old.promise);
  a.click("open");
  a.task.end();
  old.resolve(a.current);
  await a.task.settle();
  b.task.end();
  await c.tick();
  expect(c.offers()).toBe(0);
  expect(a.events.some((e) => e?.kind === "review")).toBe(false);
  c.bound("11:56");
  await walk("11:51", c);
  expect(c.offers()).toBe(1);
});

it("临近截止时已断网，即便首次复核失败也只显示一次未知，不展示书名、不自动确认", async () => {
  for (const known of [true, false]) {
    const seen = new Set<number>();
    const a = sample("不应泄露", seen);
    set("10:54");
    if (known) await a.tick();
    a.online(false);
    vi.setSystemTime(Date.parse(at("10:55")) - 1000);
    await a.tick();
    expect(a.events).toHaveLength(0);
    set("10:55");
    await a.tick();
    expect(a.view()).toEqual({ kind: "unknown", until: Date.parse(at("11:00")) });
    await a.choose("continue");
    await walk("10:56", a);
    expect(a.events).toHaveLength(1);
    await a.choose("dismiss");
    a.online(true);
    await a.tick(true);
    expect(a.view()).toBeUndefined();
    expect(a.confirmations).toHaveLength(0);
    a.task.end();
    const restarted = sample("不应泄露", seen);
    restarted.changed(a.current);
    await restarted.tick();
    expect(restarted.events).toHaveLength(0);
    restarted.task.end();
  }
});

it("先离线提醒，核对恢复正常后只能从当前提示主动查看，网页延期立即撤掉旧提示", async () => {
  const a = sample("乙");
  set("10:56");
  a.online(false);
  await a.tick();
  expect(a.view()?.kind).toBe("unknown");
  const old = a.click;
  a.online(true);
  await walk("10:57", a);
  expect(a.view()?.kind).toBe("offer");
  old("open");
  await a.task.settle();
  expect(a.view()?.kind).toBe("offer");
  await a.choose("open");
  expect(a.view()?.kind).toBe("review");
  const stale = a.click;
  a.bound("11:57");
  await a.tick(true);
  stale("continue");
  await a.task.settle();
  expect(a.view()).toBeUndefined();
  expect(a.confirmations).toHaveLength(0);
  await walk("11:52", a);
  expect(a.view()?.kind).toBe("offer");
  a.task.end();
});

it("到期时仍在网络中，迟到的旧核对不能替换网页已延长的结果", async () => {
  const a = sample();
  set("10:59");
  await a.tick();
  const slow = deferred<Checked>();
  let aborted = false;
  const old = a.current;
  a.check((signal) => {
    signal.addEventListener("abort", () => {
      aborted = true;
    });
    return slow.promise;
  });
  a.click("open");
  a.bound("11:59");
  a.check(() => Promise.resolve(a.current));
  set("11:00");
  a.task.tick();
  slow.resolve(old);
  await a.task.settle();
  expect(aborted).toBe(true);
  expect(a.view()).toBeUndefined();
  expect(a.task.done).toBe(false);
  expect(a.deadlines.at(-1)).toBe(at("11:59"));
  await walk("11:54", a);
  expect(a.offers()).toBe(2);
  a.task.end();
});

it("本人验证被拒后，即使锁屏再唤醒或断网重连，也不能对同一截止点再次提供继续操作", async () => {
  for (const lock of [true, false]) {
    const a = sample("甲");
    set("10:56");
    await a.tick();
    await a.choose("open");
    await a.choose("continue");
    expect(a.view()?.kind).toBe("web");
    if (lock) await a.tick(true);
    else {
      a.online(false);
      await walk("10:57", a);
      a.online(true);
      await walk("10:58", a);
    }
    await a.choose("open");
    await a.choose("continue");
    expect(a.offers()).toBe(1);
    expect(a.confirmations).toHaveLength(1);
    a.bound("11:58");
    await a.tick(true);
    await walk("11:53", a);
    expect(a.view()?.kind).toBe("offer");
    a.task.end();
  }
});
