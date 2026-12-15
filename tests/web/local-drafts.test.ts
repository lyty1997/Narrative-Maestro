/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：验证同章持有权、独立工作稿与备份、跨登录授权及迟到写入不能破坏存储证据。
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  ChapterLock,
  ChapterLockUnavailableError,
  chapterPartition,
  requestBrowserChapterLock
} from "../../apps/web/src/features/chapters/chapter-lock.ts";
import type { ChapterWriteLease } from "../../apps/web/src/features/chapters/write-access.ts";
import { LocalDraftSchema, type LocalCopies } from "../../apps/web/src/features/editor/draft-record.ts";
import type { LocalDraftStore } from "../../apps/web/src/features/editor/local-drafts.ts";
import { createAuthTransitionCleanupPipeline } from "../../apps/web/src/features/auth/cleanup.ts";
import { createSessionQueryClientOwner } from "../../apps/web/src/api/session-query-client.ts";
import {
  copies,
  input,
  LocalEnvironment,
  partition,
  publishedBasis,
  syncBasis,
  take,
  userSession
} from "../helpers/local-drafts.ts";
import { CHAPTER, EVENT, OTHER, PROJECT, RULE, TASK } from "../helpers/writer-fixture.ts";

const week = 7 * 24 * 60 * 60 * 1000;
const signal = () => new AbortController().signal;
let env: LocalEnvironment;
let store: LocalDraftStore;
let lease: ChapterWriteLease;
let authorised = true;
const read = () => copies(store.read());
const save = (content = input.content, expected = read()): LocalCopies =>
  copies(store.checkpoint(lease, { expected, input: { ...input, content } }));
const publish = (): LocalCopies => {
  const saved = copies(store.sync(lease, save(), syncBasis));
  return copies(store.published(lease, saved, publishedBasis));
};
const raw = () => env.raw.get(store.key);
function stored() {
  const text = raw();
  if (!text) throw new Error("需要一份已保存的记录");
  return LocalDraftSchema.parse(JSON.parse(text));
}
async function drop(): Promise<void> {
  lease.release();
  await Promise.resolve();
}
beforeEach(async () => {
  env = new LocalEnvironment();
  authorised = true;
  store = env.store({}, () => authorised);
  lease = await take(store.lock);
});
afterEach(async () => {
  await drop();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  expect(env.held.size).toBe(0);
});
describe("#208 账号分区与独立副本", () => {
  it("登录代次不进入分区名，四项身份按规范形式隔离", () => {
    const next = chapterPartition(userSession, EVENT, { projectId: PROJECT, chapterId: CHAPTER });
    const upper = env.store({
      userId: TASK.toUpperCase(),
      chapterId: CHAPTER.toUpperCase(),
      authEpoch: RULE.toUpperCase()
    });
    expect(store.key).toBe(`nm:drafts:v2:${OTHER}:${TASK}:${PROJECT}:${CHAPTER}`);
    expect(env.store(next).key).toBe(store.key);
    expect(env.store(next).lock.name).toBe(store.lock.name);
    expect(upper.lock.scope).toEqual(partition);
    expect(() => env.store({ projectId: PROJECT + ":x" })).toThrow();
  });
  it.each(["", input.content, "🙂".repeat(128), "\r\n\n\r", "a\u0301 / 中 / 끝"])(
    "四态依次落盘，逐字保留且代次不复用 %#",
    (content) => {
      const pending = save(content);
      expect(stored().working).toMatchObject({
        ...input,
        content,
        attempts: 0,
        sync_status: "pending_save",
        auth_epoch: partition.authEpoch
      });
      const failed = copies(store.sync(lease, pending, null));
      expect(stored().working).toMatchObject({ content, attempts: 1, sync_status: "sync_failed" });
      const synced = copies(store.sync(lease, failed, syncBasis));
      expect(stored().working).toMatchObject({
        ...syncBasis,
        content,
        sync_status: "synced_to_l2",
        attempts: 2,
        last_synced_at: env.time
      });
      env.time++;
      const done = copies(store.published(lease, synced, publishedBasis));
      expect(read()).toEqual(done);
      expect(stored().working).toBeNull();
      expect(stored().backup).toMatchObject({
        ...publishedBasis,
        content,
        sync_status: "committed_to_git",
        last_synced_at: env.time
      });
      expect(
        new Set(
          [pending.working, failed.working, synced.working, done.backup].map((copy) => copy?.generation)
        ).size
      ).toBe(4);
      const before = raw();
      env.time += week;
      expect(store.published(lease, synced, publishedBasis)).toEqual({ kind: "failure", reason: "changed" });
      expect(raw()).toBe(before);
      expect(env.writes).toHaveLength(4);
      expect(Object.isFrozen(done.backup)).toBe(true);
    }
  );
  it("对随机 Unicode 序列全长回读，时钟回拨时用代次裁决，旧回执永不覆盖", () => {
    let value = 17;
    const next = () => {
      value = (Math.imul(value, 1664525) + 1013904223) >>> 0;
      return value;
    };
    const alphabet = Array.from("a\r\n一 \t😀𝄞e\u0301[]{}\\/-");
    const generations = new Set<string>();
    let current = read();
    for (let i = 0; i < 96; i++) {
      const content = Array.from({ length: next() % 51 }, () => alphabet[next() % alphabet.length]).join("");
      env.time -= next() % 1000;
      const old = current;
      current = save(content, old);
      expect(read().working?.content).toBe(content);
      const saved = stored().working;
      if (!saved) throw new Error("未存储");
      generations.add(saved.generation);
      expect(store.sync(lease, old, syncBasis)).toMatchObject({ kind: "failure", reason: "changed" });
    }
    expect(generations.size).toBe(96);
  });
  it("发布 A → 编辑 B → 丢弃 B，下一次核实发布 C 后才替换 A", () => {
    const a = publish();
    const b = save("B");
    expect(b.backup).toEqual(a.backup);
    const after = copies(store.delete(lease, b, "working"));
    expect(after).toEqual(a);
    const c = copies(
      store.checkpoint(lease, { expected: after, input: { ...input, ...publishedBasis, content: "C" } })
    );
    const synced = copies(store.sync(lease, c, { ...publishedBasis, draft_revision: 7 }));
    env.time++;
    const final = copies(
      store.published(lease, synced, { chapter_revision: 9, draft_revision: 8, base_git_ref: "c".repeat(40) })
    );
    expect(stored().working).toBeNull();
    expect(stored().backup).toMatchObject({ content: "C", last_synced_at: env.time });
    expect(final.backup?.generation).not.toBe(a.backup?.generation);
    expect(store.delete(lease, a, "backup")).toMatchObject({ kind: "failure", reason: "changed" });
    expect(read()).toEqual(final);
  });
  it("迟到的清理、同步、成功发布不能更新同文新代次", () => {
    const a = publish();
    const stale = copies(store.sync(lease, save(), syncBasis));
    const current = save();
    const before = raw();
    for (const action of [
      () => store.sync(lease, stale, syncBasis),
      () => store.published(lease, stale, publishedBasis),
      () => store.delete(lease, stale, "working"),
      () => store.checkpoint(lease, { expected: stale, input })
    ])
      expect(action()).toEqual({ kind: "failure", reason: "changed" });
    expect(raw()).toBe(before);
    expect(read()).toEqual(current);
    expect(current.backup).toEqual(a.backup);
    expect(store.sync(lease, { ...current }, null)).toMatchObject({ kind: "failure", reason: "denied" });
  });
  it.each(["userId", "tenantId", "projectId", "chapterId"] as const)(
    "%s 不同，不读取旧键、复制、导出、删除或收走备份",
    async (part) => {
      const original = publish();
      const bytes = raw();
      env.time += week + 1;
      env.reads.length = 0;
      const other = env.store({ [part]: EVENT });
      const key = other.key;
      expect(key).not.toBe(store.key);
      const held = await take(other.lock);
      try {
        expect(other.read()).toEqual({ kind: "ready", scope: other.lock.scope, working: null, backup: null });
        expect(other.delete(held, original, "backup")).toMatchObject({ kind: "failure", reason: "denied" });
        expect(await other.collect(signal())).toBe("kept");
        expect(
          other.checkpoint(held, { expected: copies(other.read()), input: { ...input, content: "B" } }).kind
        ).toBe("ready");
        expect(env.reads.every((item) => item === key)).toBe(true);
        expect(raw()).toBe(bytes);
      } finally {
        held.release();
      }
    }
  );
  it("本人重新登录只交付确认入口，手动核实精确副本后才可读，拒绝伪造及重复确认", async () => {
    const a = publish();
    const b = save("私稿 B");
    const bytes = raw();
    await drop();
    const again = env.store({ authEpoch: EVENT });
    const notice = again.read();
    expect(notice).toEqual({ kind: "needs_confirmation" });
    if (notice.kind !== "needs_confirmation") throw new Error("缺确认入口");
    env.time += week + 1;
    expect(await again.collect(signal())).toBe("kept");
    const held = await take(again.lock);
    try {
      expect(again.confirm(held, { ...notice })).toEqual({ kind: "failure", reason: "denied" });
      expect(again.delete(held, a, "backup")).toMatchObject({ kind: "failure" });
      const confirmed = { ...b, scope: again.lock.scope };
      expect(again.confirm(held, notice)).toEqual(confirmed);
      expect(again.confirm(held, notice)).toMatchObject({ kind: "failure" });
      expect(again.read()).toEqual(confirmed);
      expect(raw()).toBe(bytes);
      const next = copies(again.checkpoint(held, { expected: copies(again.read()), input }));
      expect(next.working?.auth_epoch).toBe(EVENT);
      expect(next.backup).toEqual(a.backup);
      expect(again.read()).toEqual(next);
    } finally {
      held.release();
    }
  });
  it("确认前换过数据或权限撤销时不交付正文", async () => {
    save();
    const again = env.store({ authEpoch: EVENT }, () => authorised);
    const old = again.read();
    save("更改");
    await drop();
    const held = await take(again.lock);
    try {
      if (old.kind !== "needs_confirmation") throw new Error("缺确认入口");
      expect(again.confirm(held, old)).toEqual({ kind: "failure", reason: "changed" });
      const notice = again.read();
      if (notice.kind !== "needs_confirmation") throw new Error("缺确认入口");
      authorised = false;
      const count = env.reads.length;
      expect(again.confirm(held, notice)).toEqual({ kind: "failure", reason: "denied" });
      expect(again.read()).toEqual({ kind: "failure", reason: "denied" });
      expect(await again.collect(signal())).toEqual({ kind: "failure", reason: "denied" });
      expect(env.reads.length).toBe(count);
    } finally {
      held.release();
    }
  });
});

describe("#208 写入故障与保留期", () => {
  it.each([
    ["security", "security"],
    ["get", "storage"],
    ["set", "storage"],
    ["quota", "quota"],
    ["serialize", "serialization"],
    ["truncate", "serialization"]
  ] as const)("%s 不破坏备份与工作稿", (fault, reason) => {
    publish();
    const synced = copies(store.sync(lease, save("B"), syncBasis));
    const bytes = raw();
    const count = env.writes.length;
    env.fault = fault;
    const result = { kind: "failure", reason };
    expect(store.checkpoint(lease, { expected: synced, input })).toEqual(result);
    expect(store.published(lease, synced, publishedBasis)).toEqual(result);
    expect(store.delete(lease, synced, "working")).toEqual(result);
    expect(env.writes.length).toBe(count);
    expect(raw()).toBe(bytes);
    env.fault = undefined;
    expect(read()).toEqual(synced);
  });
  it("唯一位置删除失败保留原字节", () => {
    const original = save();
    const bytes = raw();
    env.fault = "delete";
    expect(store.delete(lease, original, "working")).toEqual({ kind: "failure", reason: "storage" });
    expect(raw()).toBe(bytes);
  });
  it.each([
    "语法错误",
    "格式过新",
    "账号不符",
    "缺少分区",
    "非法围栏",
    "位置错误",
    "无时间",
    "额外字段"
  ] as const)("隔离 %s，不以当前账号或同章内容猜归属", async (problem) => {
    const expected = publish();
    const record = stored();
    const oldKey = `nm:drafts:${PROJECT}:${CHAPTER}`;
    const invalid = {
      语法错误: "{broken",
      格式过新: JSON.stringify({ ...record, schema_version: 3 }),
      账号不符: JSON.stringify({ ...record, tenant_id: EVENT }),
      缺少分区: JSON.stringify({ ...record, user_id: undefined }),
      非法围栏: JSON.stringify({ ...record, backup: { ...record.backup, draft_revision: 0 } }),
      位置错误: JSON.stringify({ ...record, working: record.backup, backup: null }),
      无时间: JSON.stringify({ ...record, backup: { ...record.backup, last_synced_at: undefined } }),
      额外字段: JSON.stringify({ ...record, future: 1 })
    }[problem];
    env.raw.set(store.key, invalid);
    env.raw.set(oldKey, "legacy");
    env.reads.length = 0;
    env.time += week * 2;
    const error = { kind: "failure", reason: problem === "账号不符" ? "foreign" : "corrupt" };
    expect(store.read()).toEqual(error);
    expect(store.read()).toEqual(error);
    expect(store.checkpoint(lease, { expected, input })).toEqual(error);
    expect(store.delete(lease, expected, "backup")).toEqual(error);
    expect(await store.collect(signal())).toEqual(error);
    expect(env.raw.get(oldKey)).toBe("legacy");
    expect(env.reads.every((key) => key === store.key)).toBe(true);
    expect(raw()).toBe(invalid);
  });
  it("非法本地输入与不可能的发布回执不破坏工作稿", () => {
    const current = save();
    const bytes = raw();
    for (const change of [
      { content: "x\u0000y" },
      { draft_revision: 0 },
      { chapter_revision: 1.5 },
      { base_git_ref: "" },
      { draft_session_id: "" }
    ]) {
      expect(store.checkpoint(lease, { expected: current, input: { ...input, ...change } })).toEqual({
        kind: "failure",
        reason: "invalid"
      });
    }
    expect(store.published(lease, current, publishedBasis)).toMatchObject({ kind: "failure" });
    expect(raw()).toBe(bytes);
    const synced = copies(store.sync(lease, current, syncBasis));
    const after = raw();
    for (const change of [{ base_git_ref: null }, { chapter_revision: 6 }, { draft_revision: 7 }]) {
      expect(store.published(lease, synced, { ...publishedBasis, ...change })).toMatchObject({
        kind: "failure"
      });
    }
    expect(raw()).toBe(after);
  });
  it.each(["pending_save", "sync_failed", "synced_to_l2"] as const)(
    "保留 %s，即使备份过期也只清理备份",
    async (state) => {
      publish();
      const pending = save("B");
      const current =
        state === "pending_save"
          ? pending
          : copies(store.sync(lease, pending, state === "sync_failed" ? null : syncBasis));
      await drop();
      env.time += week * 20;
      expect(await store.collect(signal())).toBe("removed");
      expect(read()).toEqual({ ...current, backup: null });
      expect(stored().working).toEqual(current.working);
      expect(await store.collect(signal())).toBe("kept");
    }
  );
  it("只在超过 7 天、无持有者时清理，最后一份删除才移除键", async () => {
    publish();
    const bytes = raw();
    const start = env.time;
    for (const delta of [-week, 0, week - 1, week]) {
      env.time = start + delta;
      expect(await store.collect(signal())).toBe("kept");
    }
    env.time += 1;
    expect(await env.store().collect(signal())).toBe("busy");
    expect(raw()).toBe(bytes);
    await drop();
    env.fault = "delete";
    expect(await store.collect(signal())).toEqual({ kind: "failure", reason: "storage" });
    expect(raw()).toBe(bytes);
    env.fault = undefined;
    expect(await store.collect(signal())).toBe("removed");
    expect(raw()).toBeUndefined();
  });
  it.each(["新备份", "新工作稿", "时钟回拨", "申请失效", "拒绝"] as const)(
    "扫描至拿锁之间发生%s，必须复核预期记录和授权",
    async (change) => {
      const original = publish();
      const start = env.time;
      env.time += week + 1;
      const abort = new AbortController();
      let expected = original;
      const scan = env.store(
        {},
        () => true,
        async (name, run) => {
          switch (change) {
            case "拒绝":
              throw new Error("no");
            case "新备份":
              expected = publish();
              break;
            case "新工作稿":
              expected = save("B");
              break;
            case "时钟回拨":
              env.time = start;
              break;
            case "申请失效":
              abort.abort();
              break;
          }
          await drop();
          return env.request(name, run);
        }
      );
      const result = await scan.collect(abort.signal);
      if (change === "新工作稿") {
        expect(result).toBe("removed");
        expect(read()).toEqual({ ...expected, backup: null });
      } else {
        expect(result).not.toBe("removed");
        expect(read()).toEqual(expected);
      }
    }
  );
});

describe("#208 同章独占与原编辑者收尾", () => {
  it("并行申请仅一位持有者，审核只能借用自己的持有权，失去资格的旧回调无效", async () => {
    await drop();
    const other = env.store();
    const [editor, review] = await Promise.all([store.lock.acquire(signal()), other.lock.acquire(signal())]);
    if (!editor) throw new Error("首位未持有");
    lease = editor;
    expect(review).toBeNull();
    expect(other.lock.borrow(editor)).toBeNull();
    const borrowed = store.lock.borrow(editor);
    if (!borrowed) throw new Error("无法借用");
    expect(borrowed.isCurrent()).toBe(true);
    expect(await store.lock.acquire(signal())).toBeNull();
    expect(store.lock.borrow(editor)).toBeNull();
    expect(() => store.exitCheckpoint(borrowed, () => null)).toThrow();
    borrowed.release();
    expect(borrowed.isCurrent()).toBe(false);
    expect(editor.isCurrent()).toBe(true);
    const old = save("A");
    const last = store.lock.borrow(editor);
    await drop();
    expect(last?.signal.aborted).toBe(true);
    const current = await take(other.lock);
    try {
      const result = other.checkpoint(current, {
        expected: copies(other.read()),
        input: { ...input, content: "B" }
      });
      const bytes = raw();
      for (const candidate of [
        editor,
        borrowed,
        current,
        { ...editor, isCurrent: () => true, signal: signal() }
      ]) {
        expect(store.sync(candidate, old, syncBasis)).toEqual({ kind: "failure", reason: "denied" });
        expect(store.delete(candidate, old, "working")).toEqual({ kind: "failure", reason: "denied" });
        expect(store.checkpoint(candidate, { expected: old, input })).toEqual({
          kind: "failure",
          reason: "denied"
        });
      }
      expect(other.read()).toEqual(result);
      expect(raw()).toBe(bytes);
    } finally {
      current.release();
    }
  });
  it("申请后、收到锁前取消与权限失效不能交付资格", async () => {
    for (const reason of ["取消", "撤权"]) {
      const waiting = new AbortController();
      const next = env.store(
        { chapterId: TASK },
        () => !waiting.signal.aborted,
        async (name, run) => {
          await Promise.resolve();
          return env.request(name, run);
        }
      );
      const result = next.lock.acquire(reason === "取消" ? waiting.signal : signal());
      waiting.abort();
      expect(await result).toBeNull();
      expect(env.writes).toHaveLength(0);
    }
  });
  it("锁请求同步失败或异步拒绝时不使用 localStorage 猜占用", async () => {
    for (const request of [
      () => {
        throw new Error("不可用");
      },
      () => Promise.reject(new Error("拒绝"))
    ]) {
      const next = env.store({}, () => true, request);
      await expect(next.lock.acquire(signal())).rejects.toBeInstanceOf(ChapterLockUnavailableError);
    }
    const denied = new ChapterLock(
      partition,
      () => {
        throw new Error("已换代");
      },
      env.request
    );
    expect(await denied.acquire(signal())).toBeNull();
    expect(env.reads).toHaveLength(0);
    expect(env.writes).toHaveLength(0);
  });
  it("Web Locks 只申请 exclusive + ifAvailable，不强抢或等待上一页", async () => {
    vi.stubGlobal("navigator", {});
    expect(() => requestBrowserChapterLock(store.lock.name, () => Promise.resolve())).toThrow(
      ChapterLockUnavailableError
    );
    const request = vi.fn((name: string, options: LockOptions, run: (lock: Lock | null) => Promise<void>) => {
      expect(options).toEqual({ mode: "exclusive", ifAvailable: true });
      return env.request(name, (ok) => run(ok ? { name, mode: "exclusive" } : null));
    });
    vi.stubGlobal("navigator", { locks: { request } });
    const lock = new ChapterLock(partition, () => true);
    expect(await lock.acquire(signal())).toBeNull();
    await drop();
    const next = await take(lock);
    expect(next.isCurrent()).toBe(true);
    next.release();
    expect(request).toHaveBeenCalledTimes(2);
  });
  it.each([true, false])("认证切换先尝试最后一次同步备份，再清理内存，即使配额不足 %s", async (bad) => {
    const previous = save();
    const old = raw();
    const owner = createSessionQueryClientOwner();
    const events: string[] = [];
    const cleanup = createAuthTransitionCleanupPipeline(owner, () => {
      events.push("ui");
    });
    const consumer = store.exitCheckpoint(lease, () => {
      events.push("backup");
      return { expected: previous, input: { ...input, content: "编辑器的最后版本" } };
    });
    cleanup.registerCheckpointConsumer(consumer);
    cleanup.registerMemoryConsumer(store);
    cleanup.registerMemoryConsumer({
      clearForAuthTransition: () => {
        events.push("memory");
      }
    });
    owner.subscribe(() => {
      events.push("client");
    });
    authorised = false;
    if (bad) env.fault = "quota";
    expect(store.read()).toEqual({ kind: "failure", reason: "denied" });
    expect(store.checkpoint(lease, { expected: previous, input })).toEqual({
      kind: "failure",
      reason: "denied"
    });
    if (bad)
      await expect(cleanup.isolate()).rejects.toMatchObject({
        name: "AuthTransitionCleanupError",
        failureCount: 1
      });
    else await cleanup.isolate();
    await consumer.checkpointForAuthTransition();
    expect(events).toEqual(["backup", "memory", "ui", "client"]);
    expect(lease.signal.aborted).toBe(true);
    authorised = true;
    expect(store.read()).toEqual({ kind: "failure", reason: "denied" });
    if (bad) expect(raw()).toBe(old);
    else expect(stored().working).toMatchObject({ content: "编辑器的最后版本", auth_epoch: RULE });
    const other = env.store({ userId: EVENT });
    expect(other.read()).toEqual({ kind: "ready", scope: other.lock.scope, working: null, backup: null });
    expect(env.store({ authEpoch: EVENT }).read()).toEqual({ kind: "needs_confirmation" });
  });
  it("持有期结束后迟到的认证清理不取快照、不回写", async () => {
    const pending = save();
    const latest = vi.fn(() => ({ expected: pending, input }));
    const cleanup = store.exitCheckpoint(lease, latest);
    await drop();
    lease = await take(store.lock);
    save("下一轮");
    const before = raw();
    await cleanup.checkpointForAuthTransition();
    expect(latest).not.toHaveBeenCalled();
    expect(lease.isCurrent()).toBe(true);
    expect(raw()).toBe(before);
  });
});

describe("#208 首审迟到回调", () => {
  it("从无稿到新建再到删除，最早的空位置不能复活旧 checkpoint", () => {
    const empty = read();
    const b = save("B", empty);
    const gone = copies(store.delete(lease, b, "working"));
    expect(raw()).toBeUndefined();
    expect(store.checkpoint(lease, { expected: empty, input })).toMatchObject({ kind: "failure" });
    expect(raw()).toBeUndefined();
    expect(save("C", gone).working?.content).toBe("C");
  });
  it("编辑权释放通知同步到达时借用者也不得写", () => {
    const borrowed = store.lock.borrow(lease);
    if (!borrowed) throw new Error("借用失败");
    const expected = read();
    lease.signal.addEventListener("abort", () => {
      store.checkpoint(borrowed, { expected, input });
    });
    lease.release();
    expect(env.writes).toHaveLength(0);
  });
  it.each([{ draft_revision: 4 }, { draft_revision: 6 }, { base_git_ref: null }, { chapter_revision: 8 }])(
    "错误回执 %j 不将工作稿标记为已同步",
    (change) => {
      const old = save();
      const bytes = raw();
      expect(store.sync(lease, old, { ...syncBasis, ...change })).toMatchObject({ kind: "failure" });
      expect(raw()).toBe(bytes);
    }
  );
});

describe("#208 采用新依据", () => {
  it("仅本次作者已确认的三项值匹配时才能推进旧工作稿", () => {
    const old = save("B");
    const after = { ...publishedBasis, draft_revision: 7 };
    const bytes = raw();
    expect(store.sync(lease, old, after)).toMatchObject({ kind: "failure" });
    expect(store.sync(lease, old, after, { ...publishedBasis, draft_revision: 7 })).toMatchObject({
      kind: "failure"
    });
    expect(raw()).toBe(bytes);
    const saved = copies(store.sync(lease, old, after, publishedBasis));
    expect(saved.working).toMatchObject({ ...after, content: "B", sync_status: "synced_to_l2" });
    expect(stored().working).toEqual(saved.working);
  });
});

describe("#208 二审授权与清理", () => {
  it("锁申请被页面取消，浏览器尚未递交回调也须结束等候", async () => {
    let deliver!: () => Promise<void>;
    const lock = new ChapterLock(
      partition,
      () => true,
      (_name, run) =>
        new Promise<void>((resolve) => {
          deliver = async () => {
            await run(true);
            resolve();
          };
        })
    );
    const owner = new AbortController();
    let received: ChapterWriteLease | null | undefined;
    const pending = lock.acquire(owner.signal).then((result) => {
      received = result;
    });
    owner.abort();
    await Promise.resolve();
    const atAbort = received;
    await deliver();
    await pending;
    expect(atAbort).toBeNull();
    expect(received).toBeNull();
  });
  it("持有期结束再接手必须先重读，不能复用初始空稿证明", async () => {
    const empty = read();
    await drop();
    const other = env.store();
    const second = await take(other.lock);
    const pending = copies(other.checkpoint(second, { expected: copies(other.read()), input }));
    expect(other.delete(second, pending, "working").kind).toBe("ready");
    second.release();
    await Promise.resolve();
    lease = await take(store.lock);
    expect(store.checkpoint(lease, { expected: empty, input })).toMatchObject({ kind: "failure" });
    expect(raw()).toBeUndefined();
    expect(save("新稿").working?.content).toBe("新稿");
  });
  it.each([NaN, Number.POSITIVE_INFINITY])("时钟 %s 无法证明过期时保留备份", async (time) => {
    publish();
    const before = raw();
    await drop();
    env.time = time;
    expect(await store.collect(signal())).toBe("kept");
    expect(raw()).toBe(before);
  });
  it.each(["setItem", "removeItem"] as const)("%s 未生效不能伪报写入完成", (mode) => {
    const old = save("A");
    const before = raw();
    vi.spyOn(env, mode).mockImplementation(() => undefined);
    const result =
      mode === "setItem"
        ? store.checkpoint(lease, { expected: old, input })
        : store.delete(lease, old, "working");
    expect(result).toMatchObject({ kind: "failure" });
    expect(raw()).toBe(before);
  });
  it("扫描开始前已撤销，不读取本地正文", async () => {
    const owner = new AbortController();
    owner.abort();
    expect(await store.collect(owner.signal)).toBe("kept");
    expect(env.reads).toHaveLength(0);
  });
});
