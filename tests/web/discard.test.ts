/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：用原工作稿、真实同章锁和受控网络时序核对丢弃操作的授权与清理边界。
 */

import { createUuidV7, type DraftDiscardResponse, type DraftResource } from "@narrative-maestro/shared";
import { beforeEach, afterEach, describe, it, expect, vi } from "vitest";
import { canRequestDiscard } from "../../apps/web/src/features/editor/discard.ts";
import { DraftSync } from "../../apps/web/src/features/editor/draft-sync.ts";
import { resolveEditorStartup } from "../../apps/web/src/features/editor/startup.ts";
import { DiscardFixture } from "../helpers/discard.ts";
import { draftSamples as d } from "../helpers/draft-fixture.ts";
import { blocked, denied } from "../helpers/draft-sync.ts";
import { backup, pending, startup } from "../helpers/editor-startup.ts";
import { input, copies, take } from "../helpers/local-drafts.ts";
import { OTHER } from "../helpers/writer-fixture.ts";

let f: DiscardFixture;
beforeEach(() => {
  vi.useFakeTimers();
  f = new DiscardFixture();
});
afterEach(async () => {
  f.close();
  await vi.advanceTimersByTimeAsync(0);
  expect(f.env.held.size).toBe(0);
  expect(vi.getTimerCount()).toBe(0);
  vi.restoreAllMocks();
  vi.useRealTimers();
});
const tick = async (ms = 0): Promise<void> => {
  await vi.advanceTimersByTimeAsync(ms);
};
const result: DraftDiscardResponse = {
  chapter_id: d.known.chapter_id,
  discarded: true,
  draft_revision: 5,
  has_unpublished_draft: false
};
const after = { revision: 8, status: "APPROVED" as const };
describe("撤销采纳前没有工作稿", () => {
  it.each([
    { ...after, git_ref: "b".repeat(40), content_markdown: "正式版 B" },
    { revision: 8 },
    { git_ref: "b".repeat(40) },
    { content_markdown: "同版本读到别的原文" }
  ])("丢弃回执不能证明已经恢复原稿 %#", async (changed) => {
    const working = {
      ...pending,
      content: d.known.draft_content_temp,
      sync_status: "synced_to_l2" as const,
      last_synced_at: 110
    };
    await f.open(d.known, working);
    const before = f.raw;
    const command = f.controller;
    command.request(f.state, "undo");
    const screen = command.state;
    if (screen.kind !== "confirming") throw Error("缺少撤销确认");
    f.reply = (op) => {
      const result = f.commitDiscard(op);
      f.changes = changed;
      return Promise.resolve(result);
    };
    await command.confirm(screen);
    expect(command.state.kind).toBe("failed");
    expect(f.states).not.toContain("succeeded");
    expect(f.raw).toBe(before);
    expect(f.copies.working).toEqual(working);
  });

  it.each([true, false])("冻结原正式版或空白依据，响应丢失后仍以同一请求核实 %s", async (published) => {
    if (published) await f.open(d.known);
    else await f.open(d.unpublished, null, { git_ref: null, status: "BACKLOG" });
    const command = f.controller;
    command.request(f.state, "undo");
    const screen = command.state;
    if (screen.kind !== "confirming") throw Error("缺少撤销确认");
    f.reply = (op) => {
      f.commitDiscard(op);
      return Promise.reject(new Error("断线"));
    };
    await command.confirm(screen);
    expect(f.commands[0]?.body).toEqual({
      draft_revision: 4,
      chapter_revision: 7,
      base_git_ref: published ? d.known.draft_base_git_ref : null
    });
    f.reply = (op) => Promise.resolve(f.commitDiscard(op));
    await command.reconcile(f.unknown);
    expect(f.commands[1]).toBe(f.commands[0]);
    expect(command.state).toEqual({ kind: "succeeded", discarded: true, undo: true });
  });
});

describe("#212 原始意图与 D5", () => {
  it.each([d.known, d.empty, d.unknown, d.absent])(
    "真实有稿、空串、旧稿或已无稿 %# 只删工作稿",
    async (draft) => {
      const sync = await f.open(draft, pending);
      const command = f.controller;
      const start = f.raw;
      const screen = f.confirmation;
      expect(screen.proposal.seen.draft).toEqual(draft);
      expect(screen.proposal.modified).toBe(pending.content);
      await tick(61000);
      expect(f.commands.length + f.reads + f.attempts.length + f.env.writes.length).toBe(0);
      expect(f.raw).toBe(start);
      const gate = blocked<undefined>();
      const check = blocked<undefined>();
      f.reply = async (op) => {
        await gate.promise;
        return f.commitDiscard(op);
      };
      f.read = async () => {
        await check.promise;
        return f.snapshot();
      };
      const sent = command.confirm(screen);
      await command.confirm(screen);
      command.cancel(screen);
      command.request(f.state);
      await tick();
      expect(f.commands).toHaveLength(1);
      expect(f.commands[0]?.body).toEqual({ draft_revision: 4 });
      expect(f.commands[0]?.identity.idempotencyKey).toMatch(
        /^chapter\.draft\.discard:[a-f0-9-]{14}7[a-f0-9-]{21}$/u
      );
      expect(
        Object.isFrozen(f.commands[0]) &&
          Object.isFrozen(f.commands[0]?.body) &&
          Object.isFrozen(f.commands[0]?.identity)
      ).toBe(true);
      expect(f.reads).toBe(0);
      expect(f.raw).toBe(start);
      gate.finish(undefined);
      await tick();
      expect(command.state.kind).toBe("checking");
      expect(f.reads).toBe(1);
      expect(f.raw).toBe(start);
      check.finish(undefined);
      await sent;
      expect(command.state).toEqual({ kind: "succeeded", discarded: draft.has_unpublished_draft });
      expect(sync.getSnapshot().kind).toBe("stopped");
      expect(f.env.writes).toEqual([f.store.key]);
      expect(f.copies.working).toBeNull();
      expect(f.copies.backup).toEqual(backup);
      expect(f.draft).toEqual({ ...d.absent, draft_revision: draft.has_unpublished_draft ? 5 : 4 });
      expect(f.attempts).toHaveLength(0);
      expect(f.states).toEqual(["confirming", "sending", "checking", "succeeded"]);
    }
  );

  it.each([d.known, d.unknown, d.empty])("另一设备没有 L1，旧草稿可明确单独丢弃 %#", async (draft) => {
    const sync = await f.open(draft, null, after);
    expect(f.state.kind).toBe("conflict");
    const start = f.raw,
      conflict = f.state.conflict;
    const screen = f.confirmation;
    expect(screen.proposal.modified).toBeNull();
    expect(sync.conflictState()).toBeNull();
    if (!conflict) throw new Error("缺少冲突");
    expect(await sync.adopt(conflict, "l2")).toBeNull();
    expect(await sync.acceptServer(conflict)).toBe(false);
    f.controller.cancel(screen);
    expect(f.raw).toBe(start);
    await f.controller.confirm(screen);
    expect(f.commands).toHaveLength(0);
    expect(sync.conflictState()?.conflict).toBe(conflict);
    await f.controller.confirm(f.confirmation);
    expect(f.controller.state.kind).toBe("succeeded");
    expect(f.env.writes).toHaveLength(0);
    expect(f.raw).toBe(start);
    expect(f.draft.draft_revision).toBe(5);
  });

  it("未上传的新输入在确认中不触发计时、离开、强制保存或二次操作", async () => {
    const sync = await f.open(d.known, pending);
    sync.change("尚未落盘 C");
    const raw = f.raw;
    await tick(4200);
    const screen = f.confirmation;
    expect(screen.proposal.seen.local?.working?.content).toBe(pending.content);
    expect(screen.proposal.modified).toBe("尚未落盘 C");
    expect(sync.change("旧回调")).toBe(false);
    expect(sync.checkpoint()).toBe(false);
    expect(sync.hold(f.state)).toBeNull();
    expect(await sync.force(f.edit)).toBeNull();
    await tick(62000);
    expect(f.raw).toBe(raw);
    expect(f.attempts).toHaveLength(0);
    await f.controller.confirm(screen);
    expect(f.attempts).toHaveLength(0);
    expect(f.commands[0]?.body).toEqual({ draft_revision: 4 });
    expect(f.copies.working).toBeNull();
    expect(f.copies.backup).toEqual(backup);
    sync.destroy();
    expect(f.copies.working).toBeNull();
  });

  it("无本机稿，连一次未到期输入都未写入过，确认后不复活", async () => {
    const sync = await f.open();
    sync.change("只在内存");
    const bytes = f.raw;
    await f.controller.confirm(f.confirmation);
    await tick(70000);
    expect(f.controller.state).toEqual({ kind: "succeeded", discarded: false });
    expect(f.attempts.length + f.env.writes.length).toBe(0);
    expect(f.raw).toBe(bytes);
  });

  it.each([true, false])("取消零副作用，仅恢复原本存在的计时 %s", async (scheduled) => {
    const sync = await f.open(d.known, pending);
    if (scheduled) sync.change("本次新输入");
    const old = f.state;
    const before = f.raw;
    const screen = f.confirmation;
    await tick(60000);
    f.controller.cancel(screen);
    f.controller.request(old);
    expect(f.controller.state.kind).toBe("idle");
    expect(f.raw).toBe(before);
    expect(f.attempts.length + f.reads + f.env.writes.length + f.commands.length).toBe(0);
    await tick(61000);
    expect(f.attempts).toHaveLength(Number(scheduled));
    if (scheduled) expect(f.attempts[0]?.body.draft_content_temp).toBe("本次新输入");
  });
});

describe("#212 幂等回放与有界等待", () => {
  it.each([d.known, d.absent])("响应丢失后只能对账，清理与无稿都不换键 %#", async (draft) => {
    await f.open(draft, pending);
    const start = f.raw;
    const command = f.controller;
    f.reply = (op) => {
      const receipt = f.commitDiscard(op);
      if (f.commands.length === 1) throw new Error("成功后断开");
      return Promise.resolve(receipt);
    };
    const first = f.confirmation;
    await command.confirm(first);
    const resolve = f.unknown;
    expect(canRequestDiscard(resolve)).toBe(false);
    command.request(f.state);
    await command.confirm(first);
    await tick(61000);
    expect(f.commands).toHaveLength(1);
    expect(f.reads).toBe(0);
    expect(f.raw).toBe(start);
    await Promise.all([command.reconcile(resolve), command.reconcile(resolve)]);
    expect(command.state.kind).toBe("succeeded");
    expect(f.commands).toHaveLength(2);
    expect(f.commands[0]).toBe(f.commands[1]);
    expect(f.results.size).toBe(1);
    expect(f.reads).toBe(1);
    expect(f.copies.backup).toEqual(backup);
    expect(f.copies.working).toBeNull();
    await command.reconcile(resolve);
    expect(f.commands).toHaveLength(2);
  });

  it.each([
    denied(500, "system.unknown"),
    denied(409, "request.idempotency_in_progress"),
    new DOMException("取消", "AbortError"),
    new TypeError("断网")
  ])("不明确的响应和对账时前置拒绝仍保留原意图 %#", async (error) => {
    const sync = await f.open(d.known, pending);
    const raw = f.raw;
    f.reply = () => Promise.reject(error);
    await f.controller.confirm(f.confirmation);
    const old = f.unknown;
    f.reply = () => Promise.reject(denied(403, "auth.csrf_invalid"));
    await f.controller.reconcile(old);
    expect(f.unknown.operation).toBe(old.operation);
    await f.controller.reconcile(old);
    expect(f.commands).toHaveLength(2);
    expect(f.commands[1]).toBe(f.commands[0]);
    expect(f.raw).toBe(raw);
    expect(f.edit.content).toBe(pending.content);
    expect(sync.change("新输入")).toBe(false);
    expect(f.reads).toBe(0);
  });

  it("发送后超时，迟到响应不清理也不恢复编辑", async () => {
    await f.open(d.known, pending);
    const late = blocked<DraftDiscardResponse>();
    const raw = f.raw;
    f.reply = () => late.promise;
    const posted = f.controller.confirm(f.confirmation);
    await tick(30001);
    await posted;
    const old = f.unknown;
    late.finish(result);
    await tick();
    expect(f.controller.state).toBe(old);
    expect(f.raw).toBe(raw);
    expect(f.reads).toBe(0);
  });

  it("明确拒绝并核实版本未动后必须再次确认并换键", async () => {
    await f.open(d.known, pending);
    f.reply = () => Promise.reject(denied(422, "chapter.edit_not_allowed"));
    const first = f.confirmation;
    await f.controller.confirm(first);
    expect(f.controller.state.kind).toBe("failed");
    expect(f.reads).toBe(1);
    expect(f.copies.working).toEqual(pending);
    const next = f.confirmation;
    await f.controller.confirm(first);
    expect(f.commands).toHaveLength(1);
    f.reply = (op) => Promise.resolve(f.commitDiscard(op));
    await f.controller.confirm(next);
    expect(f.commands[0]?.identity.idempotencyKey).not.toBe(f.commands[1]?.identity.idempotencyKey);
    expect(f.controller.state.kind).toBe("succeeded");
  });

  it("成功后读取失败只重读，原成功不再发送", async () => {
    await f.open(d.known, pending);
    const before = f.raw;
    f.read = () => Promise.reject(new TypeError());
    await f.controller.confirm(f.confirmation);
    const state = f.controller.state;
    if (state.kind !== "read_failed") throw new Error("预期读取失败");
    expect(f.raw).toBe(before);
    f.read = () => Promise.resolve(f.snapshot());
    await Promise.all([f.controller.recheck(state), f.controller.recheck(state)]);
    expect(f.commands).toHaveLength(1);
    expect(f.reads).toBe(2);
    expect(f.controller.state.kind).toBe("succeeded");
    expect(f.copies.backup).toEqual(backup);
  });
});

describe("#212 错误与迟到结果均保留原件", () => {
  it.each([
    { discarded: false },
    { chapter_id: OTHER },
    { draft_revision: 4 },
    { draft_revision: 6 },
    { extra: true },
    { has_unpublished_draft: true }
  ])("畸形或错配的成功 %#", async (change) => {
    await f.open(d.known, pending);
    const raw = f.raw;
    f.reply = () => Promise.resolve({ ...result, ...change } as DraftDiscardResponse);
    await f.controller.confirm(f.confirmation);
    expect(f.controller.state.kind).toBe("unknown");
    expect(f.raw).toBe(raw);
    expect(f.reads).toBe(0);
  });

  it.each([
    d.known,
    { ...d.empty, draft_revision: 5 },
    { ...d.absent, draft_revision: 7 },
    { ...d.absent, draft_revision: 5, draft_base_chapter_revision: 7 },
    { ...d.absent, draft_revision: 5, draft_base_git_ref: "d".repeat(40) },
    { ...d.absent, draft_revision: 5, draft_session_id: d.known.draft_session_id },
    { ...d.absent, draft_revision: 5, draft_updated_at: d.known.draft_updated_at }
  ])("读回仍有稿、后来已被清理或依据未清 %#", async (draft) => {
    const sync = await f.open(d.known, pending);
    const raw = f.raw;
    f.read = () => {
      f.draft = draft as DraftResource;
      return Promise.resolve(f.snapshot());
    };
    await f.controller.confirm(f.confirmation);
    expect(f.controller.state.kind).not.toBe("succeeded");
    expect(sync.getSnapshot().kind).not.toBe("stopped");
    expect(f.raw).toBe(raw);
    expect(f.edit.content).toBe(pending.content);
    expect(f.attempts.length + f.env.writes.length).toBe(0);
  });

  it.each(["status", "stale", "empty"])("实际状态变化、另一个写者或已经清空 %s", async (why) => {
    await f.open(d.known, pending);
    const raw = f.raw;
    f.reply = () => {
      if (why === "status") f.changes = { status: "DRAFTING", draft_substate: "streaming", revision: 8 };
      else f.draft = { ...(why === "empty" ? d.absent : d.known), draft_revision: 5 };
      throw why === "status" ? denied(422, "chapter.edit_not_allowed") : denied();
    };
    await f.controller.confirm(f.confirmation);
    expect(f.controller.state.kind).toBe("failed");
    expect(f.state.kind).toBe(why === "status" ? "failed" : "conflict");
    expect(f.reads).toBe(1);
    expect(f.raw).toBe(raw);
    expect(f.edit.content).toBe(pending.content);
  });

  it.each(["user", "auth", "tenant", "project", "chapter"])("重读变更 %s，没有跨范围清理", async (key) => {
    await f.open(d.known, pending);
    const before = f.raw;
    const field = {
      user: "userId",
      auth: "authEpoch",
      tenant: "tenantId",
      project: "projectId",
      chapter: "chapterId"
    }[key];
    if (!field) throw new Error("缺少测试字段");
    f.read = () => {
      const read = f.snapshot();
      return Promise.resolve({ ...read, scope: { ...read.scope, [field]: createUuidV7() } });
    };
    await f.controller.confirm(f.confirmation);
    expect(f.controller.state.kind).toBe("read_failed");
    expect(f.raw).toBe(before);
  });

  it.each(["before", "sending", "reread"])("同文换代 %s 后不再清理", async (when) => {
    await f.open(d.known, pending);
    const screen = f.confirmation;
    const replace = (): void => {
      copies(f.store.checkpoint(f.lease, { expected: f.copies, input }));
    };
    if (when === "before") replace();
    if (when === "sending")
      f.reply = (op) => {
        replace();
        return Promise.resolve(f.commitDiscard(op));
      };
    if (when === "reread")
      f.read = () => {
        replace();
        return Promise.resolve(f.snapshot());
      };
    await f.controller.confirm(screen);
    expect(f.controller.state.kind).not.toBe("succeeded");
    expect(f.commands.length).toBe(Number(when !== "before"));
    expect(f.env.writes).toHaveLength(1);
    expect(f.copies.working?.content).toBe(pending.content);
    expect(f.copies.working?.generation).not.toBe(pending.generation);
  });

  it.each([false, true])("A 已发出后 B 接手，旧回执不碰 B 的新工作稿，初始有稿 %s", async (initial) => {
    await f.open(d.known, initial ? pending : null);
    const late = blocked<DraftDiscardResponse>();
    f.reply = () => late.promise;
    const old = f.controller.confirm(f.confirmation);
    await tick();
    expect(f.commands).toHaveLength(1);
    f.lease.release();
    await tick();
    const next = f.env.store();
    const lease = await take(next.lock);
    try {
      copies(
        next.checkpoint(lease, { expected: copies(next.read()), input: { ...input, content: "B 接管" } })
      );
      const bytes = f.raw;
      f.draft = { ...d.absent, draft_revision: 5 };
      late.finish(result);
      await old;
      expect(f.controller.state.kind).toBe("stopped");
      expect(f.reads).toBe(0);
      expect(f.raw).toBe(bytes);
      expect(copies(next.read()).working?.content).toBe("B 接管");
      expect(copies(next.read()).backup).toEqual(backup);
    } finally {
      lease.release();
    }
  });

  it("另一登录代次未恢复的副本不能直接交给丢弃", async () => {
    const sync = await f.open(d.known, pending);
    const raw = f.raw;
    const screen = f.confirmation;
    sync.destroy();
    await tick();
    const next = f.env.store({ authEpoch: createUuidV7() });
    const lease = await take(next.lock);
    try {
      const start = resolveEditorStartup(startup(next.read()));
      expect(start.kind).toBe("needs_confirmation");
      expect(DraftSync.open(start, next, lease, f.ports)).toBeNull();
      await f.controller.confirm(screen);
      expect(f.commands).toHaveLength(0);
      expect(f.raw).toBe(raw);
    } finally {
      lease.release();
    }
  });
});

describe("#212 首审 只用确切回执和本次读取，停写期间也要保留输入", () => {
  it("启动时已读过无稿，也不能把旧快照当作丢弃后读回", async () => {
    const sync = await f.open(d.absent, pending);
    const bytes = f.raw;
    const hold = sync.hold(f.state);
    if (!hold) throw new Error("无法保留原稿");
    const noop = { ...result, discarded: false, draft_revision: 4 };
    expect(hold.discard(noop, f.state.snapshot)).toBe(false);
    expect(f.raw).toBe(bytes);
    expect(f.reads).toBe(0);
    hold.resume();
  });
  it.each([401, 403, 404, 422])(
    "明确拒绝 %i 未重新编辑时，不把作者刚选择放弃的私有输入静默传到云端",
    async (code) => {
      const sync = await f.open(d.known, pending);
      sync.change("仅在内存、不打算上传");
      f.reply = () =>
        Promise.reject(
          denied(
            code,
            code === 401
              ? "auth.session_expired"
              : code === 403
                ? "auth.csrf_invalid"
                : code === 404
                  ? "chapter.not_found"
                  : "chapter.edit_not_allowed"
          )
        );
      const raw = f.raw;
      await f.controller.confirm(f.confirmation);
      expect(f.controller.state.kind).toBe("failed");
      await tick(61000);
      expect(f.attempts).toHaveLength(0);
      expect(f.raw).toBe(raw);
      expect(f.edit.content).toBe("仅在内存、不打算上传");
      if (code === 422) {
        expect(sync.change("后来主动编辑")).toBe(true);
        await tick(5000);
        expect(f.attempts.map((op) => op.body.draft_content_temp)).toEqual(["后来主动编辑"]);
      } else expect(sync.change("撤销后的回调")).toBe(false);
    }
  );

  it.each(["sending", "unknown", "checking"])(
    "丢弃尚未核实 %s，先卸载命令再卸载编辑器也要保全末次输入",
    async (stage) => {
      const sync = await f.open(d.known, pending);
      sync.change("尚未备份的下一代");
      const sent = blocked<DraftDiscardResponse>(),
        read = blocked<ReturnType<typeof f.snapshot>>();
      if (stage === "sending") f.reply = () => sent.promise;
      if (stage === "unknown") f.reply = () => Promise.reject(new TypeError("断开"));
      if (stage === "checking") f.read = () => read.promise;
      const request = f.controller.confirm(f.confirmation);
      await tick();
      expect(f.controller.state.kind).toBe(stage);
      f.controller.dispose();
      sync.destroy();
      await request;
      expect(f.copies.working).toMatchObject({
        content: "尚未备份的下一代",
        draft_revision: 4,
        sync_status: "pending_save"
      });
      expect(f.copies.backup).toEqual(backup);
      sent.finish(result);
      read.finish(f.snapshot());
      await tick();
      expect(f.copies.working?.content).toBe("尚未备份的下一代");
      expect(f.attempts).toHaveLength(0);
    }
  );
  it("暂停处理中不能把上一次备份交给其他命令作为可用凭据", async () => {
    const sync = await f.open(d.known, pending);
    expect(sync.isProtected()).toBe(true);
    const proposal = f.confirmation;
    expect(sync.isProtected()).toBe(false);
    f.controller.cancel(proposal);
    expect(sync.isProtected()).toBe(true);
  });
  it("清理时写入配额不足，任何回执均不能伪报已成功退出或删除发布备份", async () => {
    const sync = await f.open(d.known, pending);
    const raw = f.raw;
    f.read = () => {
      f.env.fault = "quota";
      return Promise.resolve(f.snapshot());
    };
    await f.controller.confirm(f.confirmation);
    expect(f.controller.state.kind).toBe("failed");
    expect(sync.getSnapshot().kind).not.toBe("stopped");
    expect(f.raw).toBe(raw);
    expect(f.copies.backup).toEqual(backup);
    expect(f.env.writes.length + f.attempts.length).toBe(0);
  });
  it("原本无工作副本，发送已成功，但重读前出现新的第一份工作稿", async () => {
    await f.open(d.known);
    f.read = () => {
      copies(f.store.checkpoint(f.lease, { expected: f.copies, input }));
      return Promise.resolve(f.snapshot());
    };
    await f.controller.confirm(f.confirmation);
    expect(f.controller.state.kind).not.toBe("succeeded");
    expect(f.copies.working?.content).toBe(input.content);
    expect(f.copies.backup).toEqual(backup);
  });
});

describe("#212 二审 取消不重置已等待的时间", () => {
  it("静默已到 4.9 秒时打开确认，取消后继续剩下的 100 毫秒", async () => {
    const sync = await f.open();
    sync.change("保留这份修改");
    await tick(4900);
    const before = f.raw;
    const first = f.confirmation;
    await tick(8100);
    f.controller.cancel(first);
    expect(f.raw).toBe(before);
    await tick(99);
    expect(f.attempts).toHaveLength(0);
    await tick(1);
    expect(f.attempts).toHaveLength(1);
  });
  it("连续修改中反复点开再取消，不能饿死本机和云端保存", async () => {
    const sync = await f.open();
    for (let i = 0; i < 15; i++) {
      sync.change("余下" + String(i));
      await tick(4000);
      if (i === 1) expect(f.copies.working?.content).toBe("余下1");
      if (i === 14) break;
      const current = f.confirmation;
      await tick(600);
      f.controller.cancel(current);
      expect(f.attempts).toHaveLength(0);
    }
    expect(f.attempts).toHaveLength(1);
    expect(f.draft.draft_content_temp).toBe("余下14");
  });
});

describe("#212 重审 未获得可销毁的工作副本凭据", () => {
  it("正式版超限，即便历史来源缺失也不能经冲突弹窗启动丢弃", async () => {
    await f.open(d.unknown, null, { content_markdown: "𠮷".repeat(500001) });
    expect(f.state.kind).toBe("conflict");
    f.controller.request(f.state);
    expect(f.controller.state.kind).toBe("idle");
    expect(f.env.writes.length + f.commands.length + f.reads).toBe(0);
  });
  it.each(["changed", "stale", "quota", "logout"])(
    "在打开确认前已经 %s，不能从快照获得确认",
    async (reason) => {
      const sync = await f.open(d.known, pending);
      const state = f.state;
      const command = f.controller;
      if (reason === "changed") copies(f.store.checkpoint(f.lease, { expected: f.copies, input }));
      if (reason === "stale") f.available = false;
      if (reason === "quota") f.env.fault = "get";
      if (reason === "logout") f.authorised = false;
      const before = f.raw;
      command.request(state);
      expect(command.state.kind).toBe("failed");
      expect(f.raw).toBe(before);
      expect(f.commands.length + f.reads).toBe(0);
      expect(sync.getSnapshot().kind).not.toBe("stopped");
    }
  );
});
