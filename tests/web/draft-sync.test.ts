/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：核验保存时序、代次、故障与认证切换，不允许旧响应认领新稿。
 */

import { type DraftPatchResponse } from "@narrative-maestro/shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DraftSync } from "../../apps/web/src/features/editor/draft-sync.ts";
import { resolveEditorStartup } from "../../apps/web/src/features/editor/startup.ts";
import { blocked, denied, DraftFixture } from "../helpers/draft-sync.ts";
import { draftSamples as d } from "../helpers/draft-fixture.ts";
import { backup, official, pending, startup } from "../helpers/editor-startup.ts";
import { copies, input, take } from "../helpers/local-drafts.ts";
import { EVENT, SHA } from "../helpers/writer-fixture.ts";

const time = (ms: number) => vi.advanceTimersByTimeAsync(ms);
let f: DraftFixture;
beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-12-13T06:00:00.000Z"));
  f = new DraftFixture();
});
afterEach(async () => {
  f.close();
  await time(0);
  expect(f.env.held.size).toBe(0);
  expect(vi.getTimerCount()).toBe(0);
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("#210 先在本机保全，再按一条版本链保存", () => {
  it.each([d.absent, d.empty, d.known])(
    "仅打开和取消不产生保存，显式操作必须原字节 PATCH %#",
    async (draft) => {
      const sync = await f.open(draft);
      const bytes = draft.draft_content_temp ?? official;
      expect(sync.isProtected()).toBe(true);
      await time(120_000);
      expect(f.env.writes).toHaveLength(0);
      expect(f.attempts).toHaveLength(0);
      const copy = { ...f.edit };
      expect(await sync.force(copy)).toBeNull();
      const saved = await sync.force(f.edit);
      if (!saved) throw new Error("丢失保存版本凭据");
      expect(sync.current(saved)).toBe(true);
      expect(f.attempts).toHaveLength(1);
      expect(f.checkpoints).toEqual([bytes]);
      expect(saved.write.body).toEqual({
        chapter_revision: 7,
        base_git_ref: SHA,
        draft_revision: 4,
        draft_session_id: f.copies.working?.draft_session_id,
        client_updated_at: new Date().toISOString(),
        draft_content_temp: bytes
      });
      expect(f.copies.working).toMatchObject({
        content: bytes,
        draft_revision: 5,
        sync_status: "synced_to_l2"
      });
      expect(saved.synced).toEqual(f.copies);
      expect(f.copies.backup).toEqual(backup);
      expect(sync.change(bytes)).toBe(true);
      await time(90_000);
      expect(f.attempts).toHaveLength(1);
      sync.change("新编辑");
      expect(sync.current(saved)).toBe(false);
      expect(sync.isProtected()).toBe(false);
    }
  );

  it("输入只标记 dirty，五秒完成本地，静默另计，正文未变不重复", async () => {
    const sync = await f.open();
    const start = Date.now();
    sync.change("甲");
    await time(2_400);
    sync.change("乙");
    expect(sync.isProtected()).toBe(false);
    await time(2_599);
    expect(f.env.writes).toHaveLength(0);
    await time(1);
    expect(f.copies.working).toMatchObject({ content: "乙", sync_status: "pending_save" });
    expect(sync.isProtected()).toBe(true);
    expect(f.attempts).toHaveLength(0);
    await time(2_399);
    expect(f.env.writes).toHaveLength(1);
    await time(1);
    expect(f.starts).toEqual([start + 7_400]);
    expect(f.checkpoints).toEqual(["乙"]);
    expect(f.env.writes).toHaveLength(2);
    expect(f.state).toMatchObject({ kind: "ready", dirty: false, localFailure: null });
    expect(f.copies.working).toMatchObject({ content: "乙", draft_revision: 5, sync_status: "synced_to_l2" });
    expect(f.copies.backup).toEqual(backup);
  });

  it("连续 125 秒输入每 60 秒同步，最后静默一批，始终先保存对应代次", async () => {
    const sync = await f.open();
    const at = Date.now();
    for (let n = 0; n < 125; n++) {
      sync.change("第" + String(n));
      await time(1_000);
      if ((n + 1) % 5 === 0) expect(f.copies.working?.content).toBe("第" + String(n));
    }
    await time(4_000);
    expect(f.starts.map((t) => t - at)).toEqual([60_000, 120_000, 129_000]);
    expect(f.checkpoints).toEqual(["第59", "第119", "第124"]);
    expect(f.attempts.map((a) => a.body.draft_revision)).toEqual([4, 5, 6]);
    expect(f.copies.working?.draft_revision).toBe(7);
    expect(f.peak).toBe(1);
  });

  it("B 在途已落盘 C 和 D，B 回执只推进版本，D 发送前仍是待同步", async () => {
    const sync = await f.open();
    const first = blocked<DraftPatchResponse>();
    const last = blocked<DraftPatchResponse>();
    f.handler = () => (f.attempts.length === 1 ? first.promise : last.promise);
    sync.change("B");
    await time(5_000);
    sync.change("C");
    await time(4_000);
    sync.change("D");
    await time(5_000);
    expect(f.attempts).toHaveLength(1);
    expect(f.copies.working).toMatchObject({ content: "D", draft_revision: 4, sync_status: "pending_save" });
    first.finish(f.commit(0));
    await time(0);
    expect(f.checkpoints).toEqual(["B", "D"]);
    expect(f.attempts[1]?.body).toMatchObject({ draft_content_temp: "D", draft_revision: 5 });
    expect(f.copies.working).toMatchObject({ content: "D", draft_revision: 5, sync_status: "pending_save" });
    expect(f.state.dirty).toBe(true);
    expect(sync.isProtected()).toBe(false);
    last.finish(f.commit(1));
    await time(0);
    expect(f.copies.working).toMatchObject({ content: "D", draft_revision: 6, sync_status: "synced_to_l2" });
    expect(f.copies.backup).toEqual(backup);
    expect(f.peak).toBe(1);
    expect(sync.isProtected()).toBe(true);
  });

  it("显式确认遇到在途，复用同一代、合并新一代，不把已变更的输入交给调用者", async () => {
    const sync = await f.open();
    const first = blocked<DraftPatchResponse>();
    f.handler = (write) => (f.attempts.length === 1 ? first.promise : Promise.resolve(f.committed(write)));
    sync.change("B");
    const old = sync.force(f.edit);
    const duplicate = sync.force(f.edit);
    await time(0);
    sync.change("C");
    const next = sync.force(f.edit);
    expect(f.attempts).toHaveLength(1);
    first.finish(f.commit(0));
    expect(await old).toBeNull();
    expect(await duplicate).toBeNull();
    const saved = await next;
    expect(saved?.snapshot.baseline.draft_revision).toBe(6);
    expect(saved?.edit.content).toBe("C");
    expect(f.checkpoints).toEqual(["B", "C"]);
    expect(f.peak).toBe(1);
  });
  it("首个请求与同代显式同步共用一个确认结果，无重复版本", async () => {
    const sync = await f.open();
    sync.change("A");
    const before = f.edit;
    const [first, second] = await Promise.all([sync.force(before), sync.force(before)]);
    expect(first).not.toBeNull();
    expect(first).toBe(second);
    expect(f.attempts).toHaveLength(1);
    sync.change("B");
    sync.change("A");
    expect(await sync.force(before)).toBeNull();
  });

  it.each(["quota", "serialize", "set"] as const)(
    "本地 %s 失败仍同步，原工作稿和备份不动，保留降级提示",
    async (fault) => {
      const sync = await f.open(d.known, pending);
      const saved = f.raw;
      f.env.fault = fault;
      sync.change("新内容");
      expect(sync.isProtected()).toBe(false);
      const result = await sync.force(f.edit);
      expect(result?.synced).toBeNull();
      expect(f.state.localFailure).toBeTruthy();
      expect(f.state.dirty).toBe(false);
      expect(f.draft.draft_content_temp).toBe("新内容");
      expect(f.raw).toBe(saved);
      expect(sync.isProtected()).toBe(true);
      f.env.fault = undefined;
      sync.change("再次修改");
      await time(5_000);
      expect(f.state.localFailure).toBeNull();
      expect(f.copies.backup).toEqual(backup);
      expect(f.copies.working?.draft_revision).toBe(6);
    }
  );
  it("原文和恢复均不可经强制同步绕过共享上限，普通越界输入不替换原文", async () => {
    const sync = await f.open();
    const text = "𠮷".repeat(500_000);
    expect(sync.change(text + "字")).toBe(false);
    expect(sync.change("\u0000")).toBe(false);
    expect(f.edit.content).toBe(official);
    expect(f.attempts).toHaveLength(0);
    expect(sync.change(text)).toBe(true);
    const ticket = f.edit;
    expect(sync.change(text + "字")).toBe(false);
    expect(await sync.force(ticket)).not.toBeNull();
    expect(f.draft.draft_content_temp === text).toBe(true);
    const value = startup(f.store.read(), d.absent, { content_markdown: text + "字" });
    expect(DraftSync.open(resolveEditorStartup(value), f.store, f.lease, f.ports)).toBeNull();
    expect(f.attempts).toHaveLength(1);
  });
});

describe("#210 不确定结果、竞争和采用", () => {
  it.each([d.known, d.unknown])("无 L1 时仍须明确采用，首次成功后不沿用许可 %#", async (draft) => {
    const sync = await f.open(draft, null, { revision: 8, status: "APPROVED" });
    const conflict = f.state.conflict;
    if (!conflict) throw new Error("缺来源冲突");
    expect(conflict.work).toBeNull();
    expect(sync.change("越过确认")).toBe(false);
    expect(sync.checkpoint()).toBe(false);
    expect(await sync.force({ generation: 0, content: official })).toBeNull();
    expect(await sync.adopt(conflict, "l1")).toBeNull();
    expect(await sync.adopt({ ...conflict }, "l2")).toBeNull();
    await time(65_000);
    expect(f.attempts).toHaveLength(0);
    expect(f.env.writes).toHaveLength(0);
    const adopting = sync.adopt(conflict, "l2");
    const repeated = sync.adopt(conflict, "l2");
    expect(await repeated).toBeNull();
    expect((await adopting)?.snapshot.baseline).toEqual({
      chapter_revision: 8,
      base_git_ref: SHA,
      draft_revision: 5
    });
    expect(f.attempts[0]?.body).toMatchObject({
      adopt_current_base: true,
      chapter_revision: 8,
      base_git_ref: SHA,
      draft_revision: 4,
      draft_content_temp: draft.draft_content_temp
    });
    expect(f.state.conflict).toBeNull();
    expect(await sync.adopt(conflict, "l2")).toBeNull();
    expect(f.copies.working).toMatchObject({
      draft_revision: 5,
      chapter_revision: 8,
      sync_status: "synced_to_l2"
    });
    sync.change("普通续写");
    await time(5_000);
    expect(f.attempts[1]?.body).not.toHaveProperty("adopt_current_base");
    expect(f.attempts[1]?.body.draft_revision).toBe(5);
    expect(f.copies.working).toMatchObject({ draft_revision: 6, content: "普通续写" });
    expect(f.copies.backup).toEqual(backup);
  });

  it.each(["l1", "l2", "l3"] as const)("显式选择 %s，响应前必须保留冲突原文及依据", async (source) => {
    const sync = await f.open(d.known, pending, { revision: 8 });
    const first = f.state.conflict;
    if (!first) throw new Error("缺少冲突");
    const before = f.raw;
    const wait = blocked<DraftPatchResponse>();
    f.handler = () => wait.promise;
    const preparing = sync.adopt(first, source);
    await time(0);
    const selected = { l1: input.content, l2: d.known.draft_content_temp, l3: official }[source];
    expect(f.raw).toBe(before);
    expect(f.attempts[0]?.body.draft_content_temp).toBe(selected);
    expect(sync.change("错误")).toBe(false);
    wait.finish(f.commit(0));
    const saved = await preparing;
    expect(saved?.edit.content).toBe(selected);
    expect(f.copies.working).toMatchObject({ content: selected, draft_revision: 5, chapter_revision: 8 });
    expect(f.copies.backup).toEqual(backup);
  });

  it("同 SHA 审批后对方先写，旧确认只发一次，保留本机原始版本和新读取", async () => {
    const sync = await f.open(d.known, pending, { revision: 8, status: "APPROVED" });
    const conflict = f.state.conflict;
    if (!conflict) throw new Error("缺少冲突");
    const raw = f.raw;
    f.handler = () => {
      f.draft = { ...d.current, draft_base_git_ref: SHA };
      throw denied();
    };
    expect(await sync.adopt(conflict, "l2")).toBeNull();
    const current = f.state.conflict;
    expect(current).not.toBe(conflict);
    expect(current?.original.draft).toEqual(d.known);
    expect(current?.current.baseline.draft_revision).toBe(5);
    expect(current?.work?.basis.chapter_revision).toBe(7);
    expect(current?.work?.content).toBe(pending.content);
    expect(f.raw).toBe(raw);
    expect(await sync.adopt(conflict, "l1")).toBeNull();
    await time(120_000);
    expect(f.attempts).toHaveLength(1);
  });

  it.each([
    "chapter.revision_conflict",
    "chapter.draft_base_conflict",
    "chapter.git_ref_conflict",
    "chapter.draft_revision_conflict"
  ] as const)("服务端 %s 只触发一次重读，冻结当前输入，禁止重试或回退", async (code) => {
    const sync = await f.open(d.known);
    sync.change("保存中");
    const wait = blocked<DraftPatchResponse>();
    f.handler = () => wait.promise;
    const saving = sync.force(f.edit);
    await time(0);
    sync.change("我的修改");
    f.draft = d.current;
    f.changes = { revision: 8, git_ref: d.current.draft_base_git_ref };
    wait.fail(denied(409, code));
    expect(await saving).toBeNull();
    expect(f.reads).toBe(1);
    const conflict = f.state.conflict;
    expect(conflict?.original.draft).toEqual(d.known);
    expect(conflict?.current.draft).toEqual(d.current);
    expect(conflict?.work).toMatchObject({
      content: "我的修改",
      basis: { draft_revision: 4, chapter_revision: 7 }
    });
    expect(f.copies.working).toMatchObject({
      content: "我的修改",
      sync_status: "pending_save",
      draft_revision: 4
    });
    expect(f.copies.backup).toEqual(backup);
    expect(sync.change("绕开")).toBe(false);
    expect(sync.checkpoint()).toBe(false);
    expect(await sync.force(f.edit)).toBeNull();
    await time(300_000);
    expect(f.attempts).toHaveLength(1);
  });

  it.each([
    new TypeError("断线"),
    new DOMException("已取消", "AbortError"),
    denied(503, "system.dependency_unavailable")
  ])("发送后结果未知 %#，保留并重读，显式核对不同正文进入冲突", async (error) => {
    const sync = await f.open();
    f.handler = () => Promise.reject(error);
    sync.change("待核对");
    expect(await sync.force(f.edit)).toBeNull();
    expect(f.reads).toBe(1);
    expect(f.state.kind).toBe("unknown");
    expect(f.copies.working).toMatchObject({
      sync_status: "sync_failed",
      content: "待核对",
      draft_revision: 4
    });
    expect(sync.isProtected()).toBe(false);
    expect(await sync.force(f.edit)).toBeNull();
    await time(300_000);
    expect(f.attempts).toHaveLength(1);
    await sync.check();
    expect(f.attempts).toHaveLength(1);
    expect(f.reads).toBe(2);
    expect(f.state.kind).toBe("conflict");
    expect(f.copies.backup).toEqual(backup);
  });

  it("超时重读即使看到服务器成功，也需主动核实，同正文同来源同会话才能恢复", async () => {
    const sync = await f.open();
    const wait = blocked<DraftPatchResponse>();
    f.handler = () => wait.promise;
    sync.change("待核实");
    const saved = sync.force(f.edit);
    await time(0);
    const result = f.commit(0);
    await time(30_000);
    expect(await saved).toBeNull();
    expect(f.state.kind).toBe("unknown");
    expect(f.copies.working).toMatchObject({ sync_status: "sync_failed", content: "待核实" });
    expect(f.reads).toBe(1);
    wait.finish(result);
    await time(0);
    expect(f.state.kind).toBe("unknown");
    await sync.check();
    expect(f.reads).toBe(2);
    expect(f.state).toMatchObject({ kind: "ready", dirty: false });
    expect(sync.isProtected()).toBe(true);
    expect(f.copies.working).toMatchObject({ sync_status: "synced_to_l2", draft_revision: 5 });
    expect(f.attempts).toHaveLength(1);
  });

  it.each([
    { draft_revision: 4 },
    { draft_revision: 6 },
    { draft_base_chapter_revision: 8 },
    { draft_base_git_ref: null },
    { chapter_id: EVENT }
  ])("伪成功或旧回执 %# 不能确认当前代次，重读后停止", async (change) => {
    const sync = await f.open();
    f.handler = (write) => Promise.resolve({ ...f.committed(write), ...change });
    sync.change("新稿");
    expect(await sync.force(f.edit)).toBeNull();
    expect(f.state.kind).toBe("unknown");
    expect(f.copies.working).toMatchObject({ draft_revision: 4, sync_status: "sync_failed" });
    expect(f.reads).toBe(1);
    expect(f.state.snapshot.baseline.draft_revision).toBe(4);
  });

  it("回退前 PATCH 的回执晚到，真实最新依据优先，旧响应不能清理或标记同步", async () => {
    const sync = await f.open();
    const late = blocked<DraftPatchResponse>();
    f.handler = () => late.promise;
    sync.change("回退前");
    const saved = sync.force(f.edit);
    await time(0);
    const receipt = f.commit(0);
    f.changes = { revision: 8, git_ref: "b".repeat(40), content_markdown: "恢复的正式版" };
    late.finish(receipt);
    expect(await saved).toBeNull();
    expect(f.state.kind).toBe("conflict");
    expect(f.state.conflict?.current.baseline).toEqual({
      chapter_revision: 8,
      base_git_ref: "b".repeat(40),
      draft_revision: 5
    });
    expect(f.copies.working).toMatchObject({
      content: "回退前",
      draft_revision: 4,
      sync_status: "sync_failed"
    });
    expect(f.copies.backup).toEqual(backup);
  });
});

describe("#210 交接与停止", () => {
  it("本人确认前或未持有者没有控制器，借用锁同样不能成为编辑器", async () => {
    const lease = await take(f.store.lock);
    try {
      const start = resolveEditorStartup(startup(f.store.read(), d.absent));
      const lease2 = f.store.lock.borrow(lease);
      if (!lease2) throw new Error("未借到持有权");
      expect(DraftSync.open(start, f.store, lease2, f.ports)).toBeNull();
      lease2.release();
      const next = f.env.store({ authEpoch: EVENT });
      expect(await next.lock.acquire(new AbortController().signal)).toBeNull();
      expect(DraftSync.open(start, next, lease, f.ports)).toBeNull();
      for (const state of [
        { kind: "needs_confirmation" },
        { kind: "read_only", reason: "lock" },
        { kind: "reread" }
      ] as const)
        expect(DraftSync.open(state, f.store, lease, f.ports)).toBeNull();
      expect(f.env.writes).toHaveLength(0);
      expect(f.attempts).toHaveLength(0);
    } finally {
      lease.release();
    }
  });

  it("同页交还再取得的锁也必须重新读取，旧的本地凭据不可复用", async () => {
    const lease = await take(f.store.lock);
    const start = resolveEditorStartup(startup(f.store.read(), d.absent));
    lease.release();
    await time(0);
    const next = await take(f.store.lock);
    try {
      expect(DraftSync.open(start, f.store, next, f.ports)).toBeNull();
    } finally {
      next.release();
    }
  });

  it.each([0, 4_999, 5_000])("第 %i 毫秒退出，原持有者备份最后输入，旧回调不重排", async (at) => {
    const sync = await f.open();
    const wait = blocked<DraftPatchResponse>();
    f.handler = () => wait.promise;
    sync.change("最后输入");
    await time(at);
    if (at === 5_000) sync.change("最新输入");
    const previous = f.env.writes.length;
    const cb = vi.fn();
    sync.subscribe(cb);
    f.authorised = false;
    await sync.checkpointForAuthTransition();
    await sync.checkpointForAuthTransition();
    expect(f.lease.signal.aborted).toBe(true);
    expect(sync.getSnapshot()).toEqual({ kind: "stopped", uncertain: at === 5_000 });
    expect(f.env.writes).toHaveLength(previous + 1);
    expect(f.store.read()).toEqual({ kind: "failure", reason: "denied" });
    const next = f.env.store({ authEpoch: EVENT });
    expect(next.read()).toEqual({ kind: "needs_confirmation" });
    f.authorised = true;
    expect(f.copies.working?.content).toBe(at === 5_000 ? "最新输入" : "最后输入");
    expect(f.copies.backup).toEqual(backup);
    const raw = f.raw;
    if (at === 5_000) wait.finish(f.commit(0));
    await time(300_000);
    expect(f.raw).toEqual(raw);
    expect(cb).not.toHaveBeenCalled();
    expect(f.reads).toBe(0);
    expect(f.attempts).toHaveLength(at === 5_000 ? 1 : 0);
    expect(sync.change("旧页面")).toBe(false);
  });

  it("会话已经失效且配额不足，仍然隔离，原始字节不被清空", async () => {
    const sync = await f.open(d.known, pending);
    const raw = f.raw;
    sync.change("尚未保全");
    f.authorised = false;
    f.env.fault = "quota";
    expect(() => sync.checkpointForAuthTransition()).toThrow(/备份/u);
    expect(f.lease.signal.aborted).toBe(true);
    expect(f.raw).toBe(raw);
    expect(sync.getSnapshot()).toEqual({ kind: "stopped", uncertain: false });
    expect(f.attempts).toHaveLength(0);
  });

  it("收到 401 后未授权云端重试，最后备份只交给认证隔离", async () => {
    const sync = await f.open();
    f.handler = () => Promise.reject(denied(401, "auth.session_expired"));
    sync.change("在途");
    expect(await sync.force(f.edit)).toBeNull();
    expect(f.state.kind).toBe("failed");
    expect(f.reads).toBe(0);
    expect(sync.checkpoint()).toBe(false);
    f.authorised = false;
    const count = f.env.writes.length;
    await sync.checkpointForAuthTransition();
    await time(300_000);
    expect(f.env.writes.length).toBeLessThanOrEqual(count + 1);
    expect(f.attempts).toHaveLength(1);
  });

  it.each(["lost", "destroy"] as const)("接手后迟到响应无读写，停止方式 %s", async (mode) => {
    const sync = await f.open();
    const wait = blocked<DraftPatchResponse>();
    f.handler = () => wait.promise;
    sync.change("旧页面正文");
    const ticket = f.edit;
    const result = sync.force(ticket);
    await time(0);
    const finish = f.commit(0);
    const cb = vi.fn();
    sync.subscribe(cb);
    if (mode === "lost") f.lease.release();
    else sync.destroy();
    await time(0);
    const next = f.env.store();
    const lease = await take(next.lock);
    try {
      const newer = copies(
        next.checkpoint(lease, {
          expected: copies(next.read()),
          input: { ...input, content: "接手页", draft_revision: 5 }
        })
      );
      const bytes = f.raw;
      wait.finish(finish);
      expect(await result).toBeNull();
      expect(await sync.force(ticket)).toBeNull();
      await sync.checkpointForAuthTransition();
      expect(sync.checkpoint()).toBe(false);
      await time(120_000);
      expect(f.reads).toBe(0);
      expect(cb).not.toHaveBeenCalled();
      expect(f.raw).toBe(bytes);
      expect(next.read()).toEqual(newer);
      expect(f.attempts).toHaveLength(1);
    } finally {
      lease.release();
    }
  });

  it("离开时不足五秒尽力备份，销毁与旧入口均无重复写入", async () => {
    const sync = await f.open();
    sync.change("第一秒");
    const ticket = f.edit;
    await time(1000);
    sync.destroy();
    sync.destroy();
    expect(sync.change("消失的编辑器")).toBe(false);
    expect(await sync.force(ticket)).toBeNull();
    await time(60_000);
    expect(f.env.writes).toHaveLength(1);
    expect(f.copies.working).toMatchObject({ content: "第一秒", sync_status: "pending_save" });
    expect(f.attempts).toHaveLength(0);
  });

  it("回执丢失再核实期间，不把同一浏览器新产生的同文另一代标为同步", async () => {
    const sync = await f.open();
    f.handler = (write) => {
      f.committed(write);
      throw new TypeError("失去回执");
    };
    sync.change("同一正文");
    expect(await sync.force(f.edit)).toBeNull();
    const newer = copies(
      f.store.checkpoint(f.lease, { expected: f.copies, input: { ...input, content: "同一正文" } })
    );
    expect(f.state.kind).toBe("unknown");
    await sync.check();
    expect(f.state.kind).toBe("unknown");
    expect(f.copies).toEqual(newer);
    expect(sync.isProtected()).toBe(false);
    expect(f.attempts).toHaveLength(1);
  });

  it.each(["draft", "chapter", "lock", "record"] as const)("发出前 %s 改变不得继续 PATCH", async (mode) => {
    const sync = await f.open();
    sync.change("已输入");
    if (mode === "chapter") f.changes = { revision: 8, status: "APPROVED" };
    if (mode === "draft") f.draft = d.current;
    if (mode === "lock") f.lease.release();
    if (mode === "record") f.store.checkpoint(f.lease, { expected: f.copies, input });
    const bytes = f.raw;
    await time(60_000);
    expect(f.attempts).toHaveLength(0);
    if (mode === "lock" || mode === "record") expect(f.raw).toBe(bytes);
    expect(sync.isProtected()).toBe(false);
  });
});

describe("#210 首审 多次输入与显式核对交错", () => {
  it("静默到期时旧请求仍在途，后来输入重新计时", async () => {
    const sync = await f.open();
    const gate = blocked<DraftPatchResponse>();
    f.handler = (write) => (f.attempts.length === 1 ? gate.promise : Promise.resolve(f.committed(write)));
    sync.change("B");
    await time(5_000);
    sync.change("C");
    await time(5_000);
    sync.change("D");
    gate.finish(f.commit(0));
    await time(0);
    expect(f.attempts).toHaveLength(1);
    await time(4_999);
    expect(f.attempts).toHaveLength(1);
    await time(1);
    expect(f.checkpoints).toEqual(["B", "D"]);
  });
  it("显式对账确认了先发的 B 后，尚未同步的 C 仍须推进，不能饿死", async () => {
    const sync = await f.open();
    const gate = blocked<DraftPatchResponse>();
    f.handler = (write) => (f.attempts.length === 1 ? gate.promise : Promise.resolve(f.committed(write)));
    sync.change("B");
    await time(5_000);
    sync.change("C");
    f.commit(0);
    gate.fail(new TypeError("断网"));
    await time(0);
    expect(f.state.kind).toBe("unknown");
    await time(65_000);
    expect(f.attempts).toHaveLength(1);
    await sync.check();
    expect(f.state.dirty).toBe(true);
    expect(f.copies.working).toMatchObject({ content: "C", draft_revision: 5, sync_status: "pending_save" });
    await time(5_000);
    expect(f.checkpoints).toEqual(["B", "C"]);
    expect(f.copies.working).toMatchObject({ content: "C", draft_revision: 6, sync_status: "synced_to_l2" });
  });
  it("在途期间本地写入从配额失败恢复，同一代明确备份后可按真实回执标记", async () => {
    const sync = await f.open();
    f.env.fault = "quota";
    const gate = blocked<DraftPatchResponse>();
    f.handler = () => gate.promise;
    sync.change("在线稿");
    await time(5_000);
    expect(f.state.localFailure).toBe("quota");
    f.env.fault = undefined;
    expect(sync.checkpoint()).toBe(true);
    gate.finish(f.commit(0));
    await time(0);
    expect(f.copies.working).toMatchObject({
      content: "在线稿",
      draft_revision: 5,
      sync_status: "synced_to_l2"
    });
    expect(f.state.localFailure).toBeNull();
    expect(f.attempts).toHaveLength(1);
  });
  it("显式重送前已经发现主版本改变，不为旧正文制造本机稿或云端稿", async () => {
    const sync = await f.open();
    f.changes = { revision: 8, status: "APPROVED" };
    const raw = f.raw;
    expect(await sync.force(f.edit)).toBeNull();
    expect(f.attempts).toHaveLength(0);
    expect(f.raw === raw).toBe(true);
    expect(f.state.kind).toBe("conflict");
  });
  it("持有期中原稿已被替换，不再交付旧发布凭据或保全证明", async () => {
    const sync = await f.open();
    sync.change("A");
    const saved = await sync.force(f.edit);
    if (!saved) throw new Error("缺收据");
    const changed = copies(
      f.store.checkpoint(f.lease, {
        expected: f.copies,
        input: { ...input, content: "B", draft_revision: 5 }
      })
    );
    expect(sync.current(saved)).toBe(false);
    expect(sync.isProtected()).toBe(false);
    expect(f.copies).toEqual(changed);
  });
  it.each([{ status: "APPROVED" }, { content_markdown: "另一份正文" }] as const)(
    "回执版本相同也不得接受意外变化的正式版 %#",
    async (change) => {
      const sync = await f.open();
      f.handler = (write) => {
        f.changes = change;
        return Promise.resolve(f.committed(write));
      };
      expect(await sync.force(f.edit)).toBeNull();
      expect(f.state.kind).toBe("conflict");
      expect(f.copies.working?.sync_status).not.toBe("synced_to_l2");
    }
  );
});

describe("#210 二审 清理、异常回调与作者选择", () => {
  it("冲突时配额恢复，切换身份前仍按原始依据备份尚未保全的输入", async () => {
    const sync = await f.open(d.known, pending);
    f.handler = () => {
      f.draft = d.current;
      f.changes = { revision: 8, git_ref: d.current.draft_base_git_ref };
      throw denied();
    };
    f.env.fault = "quota";
    sync.change("来自唯一可写页的最后编辑");
    expect(await sync.force(f.edit)).toBeNull();
    expect(f.state.kind).toBe("conflict");
    expect(f.copies.working?.content).toBe(pending.content);
    f.env.fault = undefined;
    f.authorised = false;
    await sync.checkpointForAuthTransition();
    f.authorised = true;
    expect(f.copies.working).toMatchObject({
      content: "来自唯一可写页的最后编辑",
      chapter_revision: 7,
      base_git_ref: SHA,
      draft_revision: 4
    });
    expect(f.attempts).toHaveLength(1);
    expect(f.copies.backup).toEqual(backup);
  });
  it("上次已保存，服务端提前变版，重送旧稿不能改变工作副本状态", async () => {
    const sync = await f.open();
    sync.change("原稿");
    const first = await sync.force(f.edit);
    expect(first).not.toBeNull();
    const raw = f.raw;
    f.changes = { revision: 8, status: "APPROVED" };
    expect(await sync.force(f.edit)).toBeNull();
    expect(f.raw).toBe(raw);
    expect(f.state.localFailure).toBeNull();
    expect(f.state.kind).toBe("conflict");
    const comparison = f.state.conflict;
    if (!comparison) throw new Error("未交付新冲突");
    expect(await sync.adopt(comparison, "l1")).not.toBeNull();
  });
  it("重新登录后检查已同步异文，不曾确认新基线时没有写入", async () => {
    const sync = await f.open(d.known, { ...pending, sync_status: "synced_to_l2" });
    expect(f.state.kind).toBe("conflict");
    const raw = f.raw;
    await sync.checkpointForAuthTransition();
    expect(f.raw).toBe(raw);
    expect(f.attempts).toHaveLength(0);
  });
  it("未知的采用响应不能把当前正文偷偷写入本机，明确核实成功后一次替换", async () => {
    const sync = await f.open(d.unknown, pending);
    const before = f.raw;
    f.handler = (write) => {
      f.committed(write);
      throw new TypeError("响应丢失");
    };
    const conflict = f.state.conflict;
    if (!conflict) throw new Error("未冻结");
    expect(await sync.adopt(conflict, "l3")).toBeNull();
    expect(f.state.kind).toBe("unknown");
    expect(f.raw).toBe(before);
    expect(await sync.adopt(conflict, "l2")).toBeNull();
    await sync.check();
    expect(f.state.kind).toBe("ready");
    expect(f.copies.working).toMatchObject({
      content: official,
      draft_revision: 5,
      sync_status: "synced_to_l2"
    });
    expect(f.copies.backup).toEqual(backup);
    expect(f.env.writes).toHaveLength(1);
    expect(f.attempts).toHaveLength(1);
  });
  it("同时间戳同内容，GET 会话不同不能据此恢复写入", async () => {
    const sync = await f.open();
    f.handler = (write) => {
      f.committed(write);
      throw new TypeError("没有回执");
    };
    expect(await sync.force(f.edit)).toBeNull();
    if (!f.draft.has_unpublished_draft) throw new Error("云端没有保存");
    f.draft = { ...f.draft, draft_session_id: EVENT };
    await sync.check();
    expect(f.state.kind).toBe("conflict");
    expect(sync.isProtected()).toBe(false);
  });
  it("同一输入本地定时与静默重叠，配额失败只尝试一次，云端仍继续", async () => {
    const sync = await f.open();
    f.env.fault = "quota";
    const attempt = vi.spyOn(f.env, "setItem");
    sync.change("新稿");
    await time(5000);
    expect(attempt).toHaveBeenCalledTimes(1);
    expect(f.attempts).toHaveLength(1);
    expect(f.state).toMatchObject({ kind: "ready", dirty: false, localFailure: "quota" });
    expect(f.draft).toHaveProperty("draft_content_temp", "新稿");
  });

  it("第一次未知在第二次确认后才成功，第二次 409 的重读失败，恢复时仍重新比较", async () => {
    const sync = await f.open();
    sync.change("同一作者");
    f.handler = () => Promise.reject(new Error("已发送，结果未知"));
    await sync.force(f.edit);
    await sync.check();
    const conflict = f.state.conflict;
    if (!conflict) throw new Error("预期交给作者确认");
    f.handler = () => {
      f.commit(0);
      return Promise.reject(denied());
    };
    f.read = () => Promise.reject(new Error("暂时无法核实"));
    expect(await sync.adopt(conflict, "l1")).toBeNull();
    expect(f.state.kind).toBe("unknown");
    f.read = () => Promise.resolve(f.snapshot());
    await sync.check();
    expect(f.state.kind).toBe("conflict");
    expect(f.state.conflict?.current.draft.draft_revision).toBe(5);
    expect(f.copies.working).toMatchObject({ draft_revision: 4, content: "同一作者" });
    expect(f.attempts).toHaveLength(2);
  });

  it("读回时已经失锁，不触发入云标记或再次刷新", async () => {
    const sync = await f.open();
    const wait = blocked<ReturnType<typeof f.snapshot>>();
    f.read = () => wait.promise;
    sync.change("正在保存");
    const result = sync.force(f.edit);
    await time(0);
    expect(f.reads).toBe(1);
    f.lease.release();
    expect(await result).toBeNull();
    const raw = f.raw;
    wait.finish(f.snapshot());
    await time(60_000);
    expect(f.raw).toBe(raw);
    expect(f.copies.working?.sync_status).toBe("pending_save");
    expect(f.reads).toBe(1);
  });
});
