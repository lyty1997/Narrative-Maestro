/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：验证冻结的正文来源、单次采用和只清理明确放弃的本机工作稿。
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { conflictView } from "../../apps/web/src/features/editor/draft-conflict.ts";
import { DraftSync } from "../../apps/web/src/features/editor/draft-sync.ts";
import { resolveEditorStartup } from "../../apps/web/src/features/editor/startup.ts";
import type { DraftConflict, DraftSource } from "../../apps/web/src/features/editor/sync-state.ts";
import { draftSamples as d } from "../helpers/draft-fixture.ts";
import { blocked, denied, DraftFixture } from "../helpers/draft-sync.ts";
import { backup, official, pending, startup } from "../helpers/editor-startup.ts";
import { copies, input, LocalEnvironment, partition, take } from "../helpers/local-drafts.ts";
import { OTHER, SHA } from "../helpers/writer-fixture.ts";

let f: DraftFixture;
beforeEach(() => {
  vi.useFakeTimers();
  f = new DraftFixture();
});
afterEach(async () => {
  f.close();
  await vi.advanceTimersByTimeAsync(0);
  expect(f.env.held.size).toBe(0);
  expect(vi.getTimerCount()).toBe(0);
  vi.restoreAllMocks();
  vi.useRealTimers();
});
function conflict(): DraftConflict {
  const c = f.state.conflict;
  if (!c) throw new Error("缺少草稿冲突");
  return c;
}
function visible() {
  const v = conflictView(conflict());
  if (!v) throw new Error("不能展示有效的冲突");
  return v;
}
const after = { revision: 8, status: "APPROVED" as const };
const advance = { ...after, git_ref: d.current.draft_base_git_ref, content_markdown: "新正式版" };
const stale = { ...pending, draft_revision: 3 };

describe("#211 比较来源与版本", () => {
  it.each([d.known, d.unknown, d.empty])("无 L1，只提供两份服务端原文 %#", async (draft) => {
    const s = await f.open(draft, null, after);
    const local = f.raw;
    const v = visible();
    expect(v.copies.map((c) => [c.source, c.content])).toEqual([
      ["l3", official],
      ["l2", draft.draft_content_temp]
    ]);
    expect(v.canAccept).toBe(false);
    expect(v.cloudConflict).toBe(true);
    expect(v.note).toContain(draft === d.unknown ? "无法确定已保存的草稿是从哪一版开始写的" : "正文未变");
    expect(v.current).toContain(SHA);
    expect(v.current).toMatch(/章节第 8 版.*草稿第 4 版/u);
    expect(v.copies[1]?.origin).toContain(draft === d.unknown ? "起始版本不明" : "章节第 7 版");
    expect(await s.adopt(conflict(), "l1")).toBeNull();
    expect(await s.acceptServer(conflict())).toBe(false);
    expect(f.reads + f.attempts.length).toBe(0);
    expect(f.raw).toBe(local);
    expect(Object.isFrozen(v) && Object.isFrozen(v.copies) && v.copies.every(Object.isFrozen)).toBe(true);
    expect(JSON.stringify(v)).not.toContain(backup.content);
  });

  it("三份正文各标真实来处，改变时间不得选边", async () => {
    const s = await f.open(d.known, pending, advance);
    const first = visible();
    expect(first.copies.map((c) => c.label)).toEqual(["正式版", "本机工作稿", "已保存的草稿"]);
    expect(first.copies.map((c) => c.content)).toEqual([
      advance.content_markdown,
      pending.content,
      d.known.draft_content_temp
    ]);
    expect(first.copies[0]?.origin).toContain(advance.git_ref);
    expect(first.current).not.toContain("Git");
    expect(first.copies[1]?.origin).toContain(SHA);
    expect(first.copies[2]?.origin).toContain(SHA);
    expect(first.note).toContain("正式版有了变化");
    s.destroy();
    await vi.advanceTimersByTimeAsync(0);
    await f.open(
      { ...d.known, draft_updated_at: "2022-01-01T00:00:00.000Z" },
      { ...pending, last_local_save_at: Date.now() + 1_000_000 },
      advance
    );
    const current = visible();
    expect(current.copies[1]?.updatedAt).not.toEqual(first.copies[1]?.updatedAt);
    expect(current.copies[2]?.updatedAt).toBe("2022-01-01T00:00:00.000Z");
    expect(current).toEqual({
      ...first,
      copies: first.copies.map((copy, index) => ({ ...copy, updatedAt: current.copies[index]?.updatedAt }))
    });
    expect(f.env.writes).toHaveLength(0);
  });

  it("无正式版时区分无引用与未知来源，只有云端一份仍可选择", async () => {
    const s = await f.open(d.unpublished, null, { ...after, git_ref: null });
    expect(visible().copies.map((copy) => copy.source)).toEqual(["l2"]);
    expect(visible().copies[0]?.origin).toContain("尚无正式版");
    expect(visible().note).not.toContain("未知");
    expect(await s.adopt(conflict(), "l3")).toBeNull();
    expect((await s.adopt(conflict(), "l2"))?.write.body).toMatchObject({
      base_git_ref: null,
      chapter_revision: 8
    });
  });

  it.each(["l1", "l2", "l3"] as const)("明确采用 %s 只绑定这次看到的三个值与原始字节", async (source) => {
    const s = await f.open(d.known, pending, advance);
    const first = conflict();
    const selected = visible().copies.find((c) => c.source === source);
    expect(selected).toBeDefined();
    const [one, two] = await Promise.all([s.adopt(first, source), s.adopt(first, "l2")]);
    expect(two).toBeNull();
    expect(one?.write.body).toMatchObject({
      adopt_current_base: true,
      draft_content_temp: selected?.content,
      base_git_ref: advance.git_ref,
      chapter_revision: 8,
      draft_revision: 4
    });
    expect(f.copies.working).toMatchObject({
      content: selected?.content,
      base_git_ref: advance.git_ref,
      chapter_revision: 8,
      draft_revision: 5
    });
    expect(f.copies.backup).toEqual(backup);
    expect(await s.acceptServer(first)).toBe(false);
    expect(await s.adopt(first, source)).toBeNull();
    await vi.advanceTimersByTimeAsync(61000);
    expect(f.attempts).toHaveLength(1);
  });

  it("发生竞争后仍可重新选择原始云端稿和原正式版，不把旧选择套在新稿", async () => {
    const s = await f.open(d.known, null, after);
    const first = conflict();
    f.handler = () => {
      f.draft = d.current;
      f.changes = advance;
      throw denied();
    };
    expect(await s.adopt(first, "l2")).toBeNull();
    expect(f.raw).toBeDefined();
    expect(f.env.writes).toHaveLength(0);
    expect(f.state.kind).toBe("conflict");
    const view = visible();
    expect(view.copies.map((c) => c.content)).toEqual([
      advance.content_markdown,
      d.current.draft_content_temp,
      d.known.draft_content_temp,
      official
    ]);
    expect(view.copies[2]?.origin).toContain("草稿第 4 版");
    expect(view.copies[1]?.origin).toContain("草稿第 5 版");
    expect(conflict().work).toBeNull();
    expect(await s.adopt(first, "l2")).toBeNull();
    await vi.advanceTimersByTimeAsync(120000);
    expect(f.attempts).toHaveLength(1);
    f.handler = (write) => Promise.resolve(f.committed(write));
    const chosen = await s.adopt(conflict(), "original_l2");
    expect(chosen?.edit.content).toBe(d.known.draft_content_temp);
    expect(chosen?.write.body).toMatchObject({
      draft_revision: 5,
      base_git_ref: advance.git_ref,
      chapter_revision: 8
    });
    expect(f.copies.working?.content).toBe(d.known.draft_content_temp);
  });

  it("本页输入尚未落盘，不宣称存在本机副本", async () => {
    const s = await f.open();
    f.env.fault = "quota";
    s.change("最新输入");
    f.handler = () => {
      f.draft = d.current;
      f.changes = advance;
      throw denied();
    };
    await s.force(f.edit);
    expect(visible().copies.find((c) => c.source === "l1")).toMatchObject({
      label: "本页修改",
      content: "最新输入"
    });
    expect(visible().canAccept).toBe(false);
    expect(f.copies.working).toBeNull();
    expect(await s.acceptServer(conflict())).toBe(false);
    expect(f.env.writes).toHaveLength(0);
  });

  it("配额导致旧工作稿和最新修改同时存在，两份均可读", async () => {
    const s = await f.open(d.known, pending);
    f.env.fault = "quota";
    s.change("本页修改");
    f.handler = () => {
      f.draft = d.current;
      f.changes = advance;
      throw denied();
    };
    await s.force(f.edit);
    expect(visible().copies.find((c) => c.source === "stored")?.content).toBe(pending.content);
    expect(visible().copies.find((c) => c.source === "l1")?.content).toBe("本页修改");
    expect(visible().canAccept).toBe(false);
    expect(f.copies.working).toEqual(pending);
  });

  it("重登只同意查看，没有自动采用的新依据", async () => {
    const earlier = f.env.store({ authEpoch: OTHER });
    const old = await take(earlier.lock);
    copies(earlier.checkpoint(old, { expected: copies(earlier.read()), input }));
    old.release();
    await vi.advanceTimersByTimeAsync(0);
    f.lease = await take(f.store.lock);
    f.changes = after;
    f.draft = d.known;
    const notice = f.store.read();
    expect(resolveEditorStartup(startup(notice, d.known, after))).toEqual({ kind: "needs_confirmation" });
    if (notice.kind !== "needs_confirmation") throw new Error("旧稿没有等待确认");
    const hash = f.raw;
    const approved = f.store.confirm(f.lease, notice);
    const start = resolveEditorStartup(startup(approved, d.known, after));
    f.sync = DraftSync.open(start, f.store, f.lease, f.ports) ?? undefined;
    expect(visible().copies.find((c) => c.source === "l1")?.content).toBe(input.content);
    await vi.advanceTimersByTimeAsync(120000);
    expect(f.attempts).toHaveLength(0);
    expect(f.raw).toBe(hash);
  });

  it.each([
    "reason",
    "owner",
    "chapter",
    "state",
    "draft",
    "base",
    "work",
    "git",
    "readOnly",
    "local",
    "draftShape",
    "throw"
  ] as const)("损坏的 %s 不能展示任何一份稿件", async (key) => {
    const s = await f.open(d.known, pending, after);
    const value = conflict(),
      snap = value.current;
    const current = { ...snap };
    const bad = { ...value };
    switch (key) {
      case "reason":
        Reflect.set(bad, "reason", "future");
        break;
      case "owner":
        current.scope = Object.freeze({ ...partition, userId: OTHER });
        break;
      case "chapter":
        current.draft = Object.freeze({ ...d.known, chapter_id: OTHER });
        break;
      case "state":
        Reflect.set(current, "status", "OTHER");
        break;
      case "draft":
        current.draft = Object.freeze({ ...d.current });
        break;
      case "base":
        current.baseline = Object.freeze({ ...snap.baseline, draft_revision: -1 });
        break;
      case "work":
        Reflect.set(bad, "work", { content: 43 });
        break;
      case "git":
        current.published = null;
        break;
      case "readOnly":
        Reflect.set(current, "textIssue", 7);
        break;
      case "local":
        Reflect.set(
          current,
          "local",
          Object.freeze({ ...snap.local, scope: { ...partition, userId: OTHER } })
        );
        break;
      case "draftShape":
        Reflect.set(current, "draft", Object.freeze({ ...d.known, draft_session_id: null }));
        break;
      case "throw":
        Object.defineProperty(bad, "original", {
          get() {
            throw new Error("坏快照");
          }
        });
        break;
    }
    bad.current = Object.freeze(current);
    expect(conflictView(Object.freeze(bad))).toBeNull();
    expect(await s.adopt(bad, "l2")).toBeNull();
    expect(await s.acceptServer(bad)).toBe(false);
    expect(f.attempts.length + f.reads + f.env.writes.length).toBe(0);
  });

  it("不支持的动作和不可用来源不产生请求", async () => {
    const s = await f.open(d.known, null, after);
    for (const value of ["", "later", "stored", "original_l3", "original_l2", "l1", "other", null, 42, {}])
      expect(await s.adopt(conflict(), value as DraftSource)).toBeNull();
    expect(f.attempts.length + f.reads + f.env.writes.length).toBe(0);
  });
});

describe("#211 接受服务端对精确工作稿的影响", () => {
  it.each([d.absent, d.empty, d.known, d.unknown, d.unpublished])(
    "使用已保存的版本 %# 只删工作稿，云端依据冲突不解冻",
    async (draft) => {
      const s = await f.open(draft, stale);
      const prev = conflict();
      const ambiguous = draft === d.unknown || draft === d.unpublished;
      expect(visible().canAccept).toBe(true);
      expect(await s.acceptServer(prev)).toBe(true);
      expect(f.copies.working).toBeNull();
      expect(f.copies.backup).toEqual(backup);
      expect(f.draft).toEqual(draft);
      expect(f.env.writes).toHaveLength(1);
      expect(f.state.kind).toBe(ambiguous ? "conflict" : "ready");
      if (ambiguous) {
        expect(conflict().work).toBeNull();
        expect(visible().canAccept).toBe(false);
        expect(f.state.edit).toBeNull();
      } else {
        expect(f.edit.content).toBe(draft.draft_content_temp ?? official);
        expect(s.isProtected()).toBe(true);
      }
      expect(await s.acceptServer(prev)).toBe(false);
      expect(f.reads).toBe(1);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(f.attempts).toHaveLength(0);
    }
  );

  it("同步链 409 后接受当前云端稿，原修改不会在下次退出再次写回", async () => {
    const s = await f.open(d.known);
    s.change("放弃这份工作稿");
    f.handler = () => {
      f.draft = d.current;
      f.changes = advance;
      throw denied();
    };
    await s.force(f.edit);
    expect(await s.acceptServer(conflict())).toBe(true);
    expect(f.edit.content).toBe(d.current.draft_content_temp);
    expect(f.copies.working).toBeNull();
    const raw = f.raw;
    await s.checkpointForAuthTransition();
    expect(f.raw).toBe(raw);
    expect(f.attempts).toHaveLength(1);
  });

  it.each(["fail", "change", "new-local", "release", "account", "quota"] as const)(
    "重读期间 %s 不清理任何一方",
    async (mode) => {
      const s = await f.open(d.known, stale);
      const c = conflict();
      const wait = blocked<ReturnType<typeof f.snapshot>>();
      f.read = () => wait.promise;
      const result = s.acceptServer(c);
      expect(await s.acceptServer(c)).toBe(false);
      expect(await s.adopt(c, "l2")).toBeNull();
      expect(f.state.kind).toBe("checking");
      const newer = f.snapshot();
      if (mode === "new-local")
        copies(
          f.store.checkpoint(f.lease, { expected: f.copies, input: { ...input, content: stale.content } })
        );
      if (mode === "change") {
        f.draft = d.current;
        f.changes = advance;
      }
      if (mode === "account") f.authorised = false;
      if (mode === "release") f.lease.release();
      if (mode === "quota") f.env.fault = "quota";
      const before = f.raw;
      if (mode === "fail") wait.fail(new Error("读取失败"));
      else wait.finish(mode === "change" ? f.snapshot() : newer);
      expect(await result).toBe(false);
      expect(f.raw).toBe(before);
      expect(f.attempts).toHaveLength(0);
      if (mode === "release" || mode === "account") {
        expect(s.conflictState()).toBeNull();
        return;
      }
      expect(f.state.kind).toBe("conflict");
      if (mode === "change") {
        expect(conflict().current.draft).toEqual(d.current);
        expect(conflict().original.draft).toEqual(d.known);
      } else expect(f.state.error).not.toBeNull();
      expect(await s.acceptServer(c)).toBe(false);
    }
  );

  it("原文已超限，冲突仍可读不可采用或接受", async () => {
    const s = await f.open(d.unknown, pending, { content_markdown: "𠮷".repeat(500001) });
    expect(visible().readOnly).toContain("50 万个字符");
    expect(await s.adopt(conflict(), "l1")).toBeNull();
    expect(await s.acceptServer(conflict())).toBe(false);
    expect(f.attempts.length + f.reads + f.env.writes.length).toBe(0);
  });
});

describe("#211 首审 竞争恢复与确认范围", () => {
  it("连续两次竞争，仍可明确选择 d4、刚选择过的 d5 与最新 d6", async () => {
    const s = await f.open(d.known, null, after);
    f.handler = () => {
      f.draft = { ...d.current, draft_base_git_ref: SHA };
      throw denied();
    };
    await s.adopt(conflict(), "l2");
    f.handler = () => {
      f.draft = {
        ...d.current,
        draft_base_git_ref: SHA,
        draft_revision: 6,
        draft_content_temp: "再次被更新"
      };
      throw denied();
    };
    await s.adopt(conflict(), "l2");
    const view = visible();
    expect(view.copies.map((c) => c.content)).toEqual(
      expect.arrayContaining([d.known.draft_content_temp, d.current.draft_content_temp, "再次被更新"])
    );
    expect(view.copies).toHaveLength(4);
    const previous = view.copies.find((c) => c.content === d.current.draft_content_temp);
    if (!previous) throw new Error("上一次选择的云端正文已丢失");
    f.handler = (write) => Promise.resolve(f.committed(write));
    expect((await s.adopt(conflict(), previous.source))?.write.body).toMatchObject({
      draft_revision: 6,
      draft_content_temp: d.current.draft_content_temp
    });
    expect(f.copies.working?.draft_revision).toBe(7);
  });
  it("只放弃本机稿后云端仍冲突，保留变版前旧 L2 供复制", async () => {
    const s = await f.open(d.known, pending, after);
    f.handler = () => {
      f.draft = { ...d.unknown, draft_revision: 5, draft_content_temp: "新的来源未知" };
      throw denied();
    };
    await s.adopt(conflict(), "l1");
    expect(await s.acceptServer(conflict())).toBe(true);
    const remaining = visible().copies.map((c) => c.content);
    expect(remaining).not.toContain(pending.content);
    expect(remaining).toEqual(expect.arrayContaining(["新的来源未知", d.known.draft_content_temp, official]));
    expect(f.copies.working).toBeNull();
    expect(f.copies.backup).toEqual(backup);
  });
  it("仅云端会话变化，即使读取端口未识别，也不清理本机副本", async () => {
    const s = await f.open(d.known, stale);
    const raw = f.raw;
    f.draft = { ...d.known, draft_session_id: OTHER };
    expect(await s.acceptServer(conflict())).toBe(false);
    expect(f.raw).toBe(raw);
    expect(f.state.kind).toBe("conflict");
  });
  it("确认读取时失锁，清理期间重新授权不得复活旧许可", async () => {
    const s = await f.open(d.unknown, pending);
    const c = conflict();
    const read = blocked<ReturnType<typeof f.snapshot>>();
    f.read = () => read.promise;
    const fresh = f.snapshot(),
      prev = f.raw;
    const answer = s.acceptServer(c);
    f.lease.release();
    await vi.advanceTimersByTimeAsync(0);
    const lease = await take(f.store.lock);
    try {
      read.finish(fresh);
      expect(await answer).toBe(false);
      expect(await s.adopt(c, "l1")).toBeNull();
      expect(f.raw).toBe(prev);
    } finally {
      lease.release();
    }
  });
});

describe("#211 二审 未冻结和损坏的嵌套来源", () => {
  it.each(["mutable", "origin", "owner", "unknownIssue", "notice", "previous"] as const)(
    "拒绝 %s",
    async (mode) => {
      await f.open(d.unknown, pending);
      const c = conflict(),
        current = { ...c.current };
      const altered = { ...c };
      if (mode === "mutable") current.baseline = { ...current.baseline };
      if (mode === "origin") altered.work = Object.freeze({ content: pending.content, basis: { ...input } });
      if (mode === "owner") current.scope = Object.freeze({ ...partition, tenantId: "bad" });
      if (mode === "unknownIssue") Reflect.set(current, "localIssue", "other");
      if (mode === "notice") current.textIssue = "";
      if (mode === "previous")
        altered.previous = Object.freeze([
          Object.freeze({ ...current, scope: Object.freeze({ ...partition, projectId: OTHER }) })
        ]);
      altered.current = Object.freeze(current);
      expect(conflictView(Object.freeze(altered))).toBeNull();
    }
  );
  it("浏览器存储不可用，仍可查看服务端冲突，没法放弃不存在的本机稿", async () => {
    const start = resolveEditorStartup(startup({ kind: "failure", reason: "security" }, d.unknown));
    f.draft = d.unknown;
    f.lease = await take(f.store.lock);
    f.sync = DraftSync.open(start, f.store, f.lease, f.ports) ?? undefined;
    expect(visible().canAccept).toBe(false);
    expect(visible().copies).toHaveLength(2);
    expect(await f.sync?.acceptServer(conflict())).toBe(false);
    expect(f.reads + f.attempts.length + f.env.writes.length).toBe(0);
  });
});

it.each(["userId", "authEpoch", "tenantId", "projectId"] as const)(
  "各自合法的两次读取不属于同一个 %s，禁止并排展示",
  async (field) => {
    await f.open(d.unknown, null, after);
    const first = conflict();
    const foreign = new LocalEnvironment().store({
      [field]: field === "tenantId" ? partition.userId : OTHER
    });
    const scope = foreign.lock.scope;
    const other = Object.freeze({ ...first.original, scope, local: copies(foreign.read()) });
    expect(conflictView(Object.freeze({ ...first, original: other, current: other }))).not.toBeNull();
    expect(conflictView(Object.freeze({ ...first, original: other }))).toBeNull();
    expect(f.reads + f.attempts.length + f.env.writes.length).toBe(0);
  }
);
