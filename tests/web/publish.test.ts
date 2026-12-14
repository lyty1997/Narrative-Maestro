/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：对照真实持锁期、上云回执和本地记录，核实版本保存、竞态与失败边界。
 */

import type {
  ChapterVersionResource,
  DraftPatchResponse,
  ErrorCode,
  ReviewReportSummary
} from "@narrative-maestro/shared";
import { afterEach, beforeEach, describe, it, expect, vi } from "vitest";
import type { VersionRead } from "../../apps/web/src/features/versions/refresh-version.ts";
import { canRequestPublish } from "../../apps/web/src/features/editor/publish.ts";
import { draftSamples as d } from "../helpers/draft-fixture.ts";
import { blocked, denied } from "../helpers/draft-sync.ts";
import { backup, official, pending } from "../helpers/editor-startup.ts";
import { input, copies, take } from "../helpers/local-drafts.ts";
import { PublishFixture } from "../helpers/publish.ts";
import { report } from "../helpers/revert.ts";
import { BASE } from "../helpers/versions.ts";
import { SHA, RULE, OTHER, TASK, writerRule } from "../helpers/writer-fixture.ts";

let f: PublishFixture;
const changed = "* 正式版 B\r\n* 远山𠮷\n";
const tick = async (ms = 0): Promise<void> => {
  await vi.advanceTimersByTimeAsync(ms);
};
beforeEach(() => {
  vi.useFakeTimers();
  f = new PublishFixture();
});
afterEach(async () => {
  f.close();
  await tick();
  expect(vi.getTimerCount()).toBe(0);
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("#213 确认后只交付当前编辑代次", () => {
  it("按本地检查点、单次 PATCH、重验规则、发布、读回、标记顺序推进", async () => {
    const sync = await f.start();
    sync.change(changed);
    const before = f.raw;
    const patch = blocked<DraftPatchResponse>(),
      rule = blocked<undefined>(),
      post = blocked<ChapterVersionResource>(),
      read = blocked<VersionRead>();
    f.handler = () => patch.promise;
    f.reply = () => post.promise;
    f.refresh = () => read.promise;
    const selected = await f.propose();
    expect(selected.initialSubmit).toBe(false);
    expect(f.raw).toBe(before);
    f.readRule = () => rule.promise;
    const commit = f.controller.confirm(selected, " 雨夜 ", false);
    await f.controller.confirm(selected, "再点一次", true);
    await tick();
    expect(f.checkpoints).toEqual([changed]);
    expect(f.copies.working?.sync_status).toBe("pending_save");
    expect(f.commands).toEqual([]);
    patch.finish(f.commit(0));
    await tick();
    expect(f.copies.working).toMatchObject({
      content: changed,
      draft_revision: 5,
      sync_status: "synced_to_l2"
    });
    expect(f.copies.backup).toEqual(backup);
    expect(f.ruleReads).toBe(2);
    expect(f.commands).toHaveLength(0);
    expect(sync.change("换稿")).toBe(false);
    rule.finish(undefined);
    await tick();
    expect(f.commands).toHaveLength(1);
    const op = f.commands[0];
    if (!op) throw new Error("没有发出请求");
    expect(op.body).toEqual({
      chapter_revision: 7,
      draft_revision: 5,
      base_git_ref: SHA,
      commit_message: "[author] edit: 雨夜",
      submit_for_review: false
    });
    expect(op.identity.idempotencyKey).toMatch(/^chapter\.publish:/u);
    expect([op, op.body, op.identity].every(Object.isFrozen)).toBe(true);
    const result = f.commitPublish(op);
    post.finish(result);
    await tick();
    expect(f.refreshes).toBe(1);
    expect(f.copies.backup).toEqual(backup);
    expect(sync.isProtected()).toBe(false);
    read.finish(f.versionRead());
    await commit;
    expect(f.controller.state).toMatchObject({
      kind: "succeeded",
      backedUp: true,
      publication: { sha: BASE, status: "USER_REVIEW", revision: 8, reused: false }
    });
    expect(f.copies.working).toBeNull();
    expect(f.copies.backup).toMatchObject({
      content: changed,
      base_git_ref: BASE,
      chapter_revision: 8,
      draft_revision: 6,
      sync_status: "committed_to_git",
      last_synced_at: f.env.time
    });
    expect(sync.getSnapshot().kind).toBe("stopped");
    expect(f.states).toEqual(["preparing", "confirming", "flushing", "sending", "checking", "succeeded"]);
    expect(f.lease.signal.aborted).toBe(true);
  });

  it.each([
    "* 原样\r\n* 𠮷\r\n",
    "1. 原文\r\n2. 末行",
    "~~~ts\r\n\r\n~~~\r\n",
    "",
    "a".repeat(499999) + "𠮷"
  ])("无编辑重送保存原字节 %#", async (content) => {
    await f.start({ content_markdown: content });
    const result = await f.save(true, " ");
    expect(f.checkpoints).toEqual([content]);
    expect(f.attempts).toHaveLength(1);
    expect(f.attempts[0]?.body).toMatchObject({ draft_content_temp: content, draft_revision: 4 });
    expect(f.attempts[0]?.body).not.toHaveProperty("adopt_current_base");
    const message = f.commands[0]?.body.commit_message;
    expect(message).toMatch(/^\[author\] re-review: Manual edit at \d\d:\d\d$/u);
    expect(f.commands[0]?.body).toEqual({
      chapter_revision: 7,
      base_git_ref: SHA,
      draft_revision: 5,
      commit_message: message,
      submit_for_review: true,
      review_rule_id: RULE,
      review_rule_revision: 7
    });
    expect(result).toMatchObject({
      kind: "succeeded",
      submitted: true,
      backedUp: true,
      publication: { sha: SHA, reused: true, status: "REVIEWING", revision: 8 }
    });
    expect(f.copies.backup?.content).toBe(content);
    expect(f.history).toHaveLength(1);
  });

  it.each(["USER_REVIEW", "APPROVED"] as const)(
    "已登记版本普通发布无额外送审与主版本推进 %s",
    async (status) => {
      await f.start({ status });
      expect(await f.save()).toMatchObject({
        kind: "succeeded",
        publication: { sha: SHA, reused: true, status, revision: 7 }
      });
      expect(f.copies.backup).toMatchObject({ chapter_revision: 7, draft_revision: 6 });
      expect(f.changes.latest_review).toEqual(report);
    }
  );
  it.each([true, false])("提交后直接读取完成的审核与新报告，是否改文 %s", async (edit) => {
    const sync = await f.start();
    f.fast = true;
    if (edit) sync.change(changed);
    const result = await f.save(true);
    expect(result).toMatchObject({
      kind: "succeeded",
      backedUp: true,
      publication: { revision: edit ? 10 : 9, status: "USER_REVIEW" }
    });
    expect(f.copies.backup?.chapter_revision).toBe(edit ? 10 : 9);
    expect(f.commands).toHaveLength(1);
    expect(f.changes.latest_review?.id).not.toBe(report.id);
  });

  it.each([d.known, d.empty])("有 L2 时确认编辑区原文，空稿也不能回填正式版 %#", async (draft) => {
    await f.start({}, draft);
    expect((await f.propose()).edit.content).toBe(draft.draft_content_temp);
    const previous = f.controller.state;
    if (previous.kind !== "confirming") throw new Error("缺少确认");
    await f.controller.confirm(previous, "云端原文", true);
    expect(f.copies.backup?.content).toBe(draft.draft_content_temp);
  });
  it.each([d.unknown, d.current])("未处理的旧依据连弹窗和强制同步都不能打开 %#", async (draft) => {
    const sync = await f.start({}, draft);
    expect(f.state.kind).toBe("conflict");
    await f.controller.request(f.state);
    expect(f.controller.state.kind).toBe("idle");
    expect(f.ruleReads).toBe(0);
    expect(f.attempts).toHaveLength(0);
    expect(f.commands).toHaveLength(0);
    if (!f.state.conflict) throw new Error("没有冲突");
    expect(await sync.adopt(f.state.conflict, "l2")).not.toBeNull();
    expect((await f.save()).kind).toBe("succeeded");
    expect(f.attempts.map((w) => w.body.adopt_current_base)).toEqual([true, undefined]);
  });

  it("打开及取消不强制同步，也不改变脏稿原来的自动保存计时", async () => {
    const sync = await f.start();
    sync.change(changed);
    const before = f.raw;
    await tick(4900);
    const p = await f.propose();
    f.controller.cancel(p);
    await f.controller.confirm(p, "", true);
    expect(f.raw).toBe(before);
    expect(f.attempts).toHaveLength(0);
    await tick(100);
    expect(f.attempts).toHaveLength(1);
    expect(f.commands).toHaveLength(0);
  });
  it("自动保存在途时确认同一代只等原 PATCH，重复确认无效", async () => {
    const sync = await f.start();
    const gate = blocked<DraftPatchResponse>();
    f.handler = () => gate.promise;
    sync.change(changed);
    await tick(5000);
    const later = f.save();
    await tick();
    expect(f.commands).toHaveLength(0);
    gate.finish(f.commit(0));
    expect((await later).kind).toBe("succeeded");
    expect(f.attempts).toHaveLength(1);
    expect(f.commands).toHaveLength(1);
  });
});

describe("#213 规则、输入与持有期", () => {
  it.each(["missing", "changed", "intents", "legacy"] as const)(
    "强制重审 %s 禁止关闭，真实确认带当前规则",
    async (reason) => {
      f.rule = writerRule(
        reason === "changed"
          ? { revision: 8 }
          : reason === "intents"
            ? { hook_design: { author_intents: [{ kind: "suspense", id: OTHER, summary: "雨声" }] } }
            : {}
      );
      await f.start();
      if (reason === "missing") delete f.changes.latest_review;
      if (reason === "legacy") {
        const legacy: ReviewReportSummary = { ...report };
        delete legacy.reviewed_rule_id;
        delete legacy.reviewed_rule_revision;
        delete legacy.reviewed_author_intent_ids;
        f.changes.latest_review = legacy;
      }
      const p = await f.propose();
      expect(p.policy.canDisable).toBe(false);
      expect(p.initialSubmit).toBe(true);
      await f.controller.confirm(p, "", false);
      expect(f.attempts).toHaveLength(0);
      expect(f.commands).toHaveLength(0);
      expect((await f.save(true)).kind).toBe("succeeded");
      expect(f.commands[0]?.body).toMatchObject({
        submit_for_review: true,
        review_rule_id: RULE,
        review_rule_revision: f.rule.revision
      });
    }
  );
  it.each(["USER_REVIEW", "APPROVED"] as const)("长改动只影响可选推荐 %s", async (status) => {
    const sync = await f.start({ status });
    sync.change("墨".repeat(250));
    const p = await f.propose();
    expect(p.policy.defaultSubmit).toBe(false);
    expect(p.initialSubmit).toBe(status === "USER_REVIEW");
    expect(p.policy.canDisable).toBe(true);
    await f.controller.confirm(p, "长改", false);
    expect(f.commands[0]?.body.submit_for_review).toBe(false);
  });
  it.each(["absent", "newRule", "sameText", "badNote", "lock"] as const)(
    "确认前 %s，零强制写入",
    async (reason) => {
      const sync = await f.start();
      if (reason === "absent") {
        f.rule = null;
        await f.controller.request(f.state);
      } else {
        const p = await f.propose();
        if (reason === "newRule") f.rule = writerRule({ id: OTHER });
        if (reason === "sameText") {
          sync.change(changed);
          sync.change(official);
        }
        if (reason === "lock") f.lease.release();
        await f.controller.confirm(p, reason === "badNote" ? "x".repeat(160) : "", true);
      }
      expect(f.controller.state.kind).not.toBe("confirming");
      expect(f.attempts).toHaveLength(0);
      expect(f.commands).toHaveLength(0);
      expect(f.copies.backup).toEqual(backup);
    }
  );
  it.each(["newRule", "removedRule", "otherPage", "account", "local", "revert", "olderProof"] as const)(
    "已同步尚未发布时 %s，保全原副本",
    async (reason) => {
      const sync = await f.start();
      sync.change(changed);
      const p = await f.propose();
      f.readRule = () => {
        if (reason === "newRule") f.rule = writerRule({ revision: 8 });
        if (reason === "removedRule") f.rule = null;
        if (reason === "otherPage") f.lease.release();
        if (reason === "account") f.authorised = false;
        if (reason === "local") copies(f.store.checkpoint(f.lease, { expected: f.copies, input }));
        if (reason === "revert")
          f.changes = { ...f.changes, revision: 8, git_ref: BASE, content_markdown: "抢先回退" };
        if (reason === "olderProof") f.available = false;
        return Promise.resolve();
      };
      await f.controller.confirm(p, "", true);
      f.authorised = true;
      expect(f.attempts).toHaveLength(1);
      expect(f.commands).toHaveLength(0);
      expect(f.copies.backup).toEqual(backup);
      expect(f.copies.working?.content).toBe(reason === "local" ? input.content : changed);
      if (reason === "revert") {
        expect(f.state.kind).toBe("conflict");
        expect(f.state.conflict?.current.published).toBe("抢先回退");
        expect(f.state.conflict?.work?.content).toBe(changed);
      }
    }
  );
  it("PATCH 已发出后有新输入，旧确认不能承接下一份正文", async () => {
    const sync = await f.start();
    const gate = blocked<DraftPatchResponse>();
    f.handler = () => gate.promise;
    const commit = f.save();
    await tick();
    expect(sync.change(changed)).toBe(true);
    gate.finish(f.commit(0));
    expect((await commit).kind).toBe("failed");
    expect(f.edit.content).toBe(changed);
    expect(f.commands).toHaveLength(0);
    expect(f.copies.backup).toEqual(backup);
  });
});

describe("#213 保存失败、未知和回放", () => {
  it.each([
    denied(),
    denied(422, "chapter.edit_not_allowed"),
    new TypeError("offline"),
    new DOMException("", "AbortError")
  ])("强制同步失败不产生版本意图 %#", async (error) => {
    await f.start();
    f.handler = () => Promise.reject(error);
    const result = await f.save(true);
    expect(result.kind).toBe("failed");
    expect(f.checkpoints).toEqual([official]);
    expect(f.commands).toHaveLength(0);
    expect(f.ruleReads).toBe(1);
    expect(f.copies.working?.content).toBe(official);
    expect(f.copies.backup).toEqual(backup);
  });
  it.each([
    [409, "chapter.revision_conflict"],
    [409, "chapter.git_ref_conflict"],
    [409, "chapter.draft_revision_conflict"],
    [409, "chapter.draft_base_conflict"],
    [409, "rule.revision_conflict"],
    [422, "review.intent_requires_review"],
    [422, "content_safety.blocked"],
    [422, "chapter.invalid_transition"],
    [422, "chapter.edit_not_allowed"]
  ] satisfies [number, ErrorCode][])("%i %s 保留原稿，再次确认须新键", async (status, code) => {
    const sync = await f.start();
    sync.change(changed);
    f.reply = () => Promise.reject(denied(status, code));
    expect((await f.save(true)).kind).toBe("failed");
    expect(f.copies.working?.content).toBe(changed);
    expect(f.draft.draft_content_temp).toBe(changed);
    expect(f.copies.backup).toEqual(backup);
    expect(f.reads).toBe(2);
    if (status === 422 || code === "rule.revision_conflict") expect(f.ruleReads).toBe(3);
    expect((await f.save(true)).kind).toBe("failed");
    expect(f.commands).toHaveLength(2);
    expect(f.commands[0]?.identity.idempotencyKey).not.toBe(f.commands[1]?.identity.idempotencyKey);
  });
  it.each([
    denied(503, "gitea.unavailable"),
    denied(500, "system.unknown"),
    denied(409, "request.idempotency_in_progress"),
    new DOMException("", "AbortError"),
    new TypeError()
  ])("响应未定不得生成新意图 %#", async (error) => {
    const sync = await f.start();
    f.reply = () => Promise.reject(error);
    await f.save();
    const state = f.unknown;
    expect(canRequestPublish(state)).toBe(false);
    await f.controller.request(f.state);
    expect(sync.change("暂不允许")).toBe(false);
    expect(await sync.force(f.edit)).toBeNull();
    expect(f.draft.draft_content_temp).toBe(official);
    f.reply = () => Promise.reject(denied(403, "auth.csrf_invalid"));
    await f.controller.reconcile(state);
    expect(f.unknown.operation).toBe(state.operation);
    expect(f.commands[1]).toBe(f.commands[0]);
    expect(f.attempts).toHaveLength(1);
    expect(f.copies.backup).toEqual(backup);
    expect(f.copies.working?.content).toBe(official);
  });
  it.each([true, false])("服务端成功后响应丢失，重放不读新规则、不续期，改文 %s", async (edit) => {
    const sync = await f.start();
    if (edit) sync.change(changed);
    f.reply = (op) => {
      f.commitPublish(op);
      return Promise.reject(new TypeError());
    };
    await f.save(true);
    const unknown = f.unknown;
    expect(f.copies.backup).toEqual(backup);
    expect(f.copies.working?.sync_status).toBe("synced_to_l2");
    f.rule = null;
    f.reply = (op) => Promise.resolve(f.commitPublish(op));
    const replay = f.controller.reconcile(unknown);
    await f.controller.reconcile(unknown);
    await replay;
    const retained = f.raw;
    f.env.time += 24 * 60 * 60 * 1000;
    await f.controller.reconcile(unknown);
    expect(f.raw).toBe(retained);
    expect(f.controller.state).toMatchObject({ kind: "succeeded", backedUp: true });
    expect(f.commands).toHaveLength(2);
    expect(f.commands[1]).toBe(unknown.operation);
    expect(f.ruleReads).toBe(2);
    expect(f.results.size).toBe(1);
    expect(f.attempts).toHaveLength(1);
  });
  it("超时后迟到成功不标记，明确同键重放后才可替换", async () => {
    await f.start();
    const gate = blocked<ChapterVersionResource>();
    f.reply = () => gate.promise;
    const result = f.save(true);
    await tick(30001);
    expect((await result).kind).toBe("unknown");
    const state = f.unknown;
    gate.finish(f.commitPublish(state.operation));
    await tick();
    expect(f.refreshes).toBe(0);
    expect(f.copies.backup).toEqual(backup);
    await f.controller.reconcile(state);
    expect(f.copies.backup?.content).toBe(official);
  });
  it("另一端抢先回退，发布拒绝时重新展示新旧两份，零重试", async () => {
    const sync = await f.start();
    sync.change(changed);
    f.reply = () => {
      f.changes = { ...f.changes, revision: 8, git_ref: BASE, content_markdown: "回退后" };
      return Promise.reject(denied(409, "chapter.revision_conflict"));
    };
    await f.save();
    expect(f.state.conflict).toMatchObject({
      original: { published: official },
      current: { published: "回退后" },
      work: { content: changed }
    });
    expect(f.copies.working?.content).toBe(changed);
    expect(f.copies.backup).toEqual(backup);
    await tick(61000);
    expect(f.commands).toHaveLength(1);
    expect(f.attempts).toHaveLength(1);
  });
});

describe("#213 D5 只在成功后替换同一份副本", () => {
  it.each([
    "revision",
    "body",
    "sha",
    "status",
    "dirty",
    "draft",
    "invalidated",
    "identity",
    "unavailable"
  ] as const)("回执成功但读取无法核对 %s，只重读", async (why) => {
    const sync = await f.start();
    sync.change(changed);
    f.refresh = () => {
      if (why === "unavailable") throw new Error("连接中断");
      const read = f.versionRead();
      const patch =
        why === "revision"
          ? { revision: 7 }
          : why === "sha"
            ? { git_ref: SHA }
            : why === "identity"
              ? { project_id: TASK }
              : why === "status"
                ? { status: "APPROVED" as const }
                : why === "dirty"
                  ? { has_unpublished_draft: true, draft_updated_at: d.known.draft_updated_at }
                  : why === "draft"
                    ? { draft_revision: 5 }
                    : {};
      return Promise.resolve({
        ...read,
        current: () => why !== "invalidated",
        chapter: { ...read.chapter, ...patch },
        content: { ...read.content, ...patch, ...(why === "body" ? { content_markdown: official } : {}) },
        draft:
          why === "dirty"
            ? { ...d.known, draft_revision: 6 }
            : why === "draft"
              ? { ...d.absent, draft_revision: 5 }
              : read.draft
      });
    };
    await f.save();
    const previous = f.unread;
    expect(f.copies.working?.content).toBe(changed);
    expect(f.copies.backup).toEqual(backup);
    expect(sync.change("禁止输入")).toBe(false);
    f.refresh = () => Promise.resolve(f.versionRead());
    await f.controller.recheck(previous);
    await f.controller.recheck(previous);
    expect(f.controller.state.kind).toBe("succeeded");
    expect(f.copies.backup?.content).toBe(changed);
    expect(f.refreshes).toBe(2);
    expect(f.commands).toHaveLength(1);
  });
  it.each(["legacy", "writer", "revert", "missing"])("最低预期版本的审核必须是发布请求 %s", async (why) => {
    await f.start();
    f.refresh = () => {
      if (why === "missing") delete f.changes.auto_review;
      else
        f.changes.auto_review =
          why === "legacy"
            ? { status: "legacy_unresolved" }
            : {
                status: "running",
                request_id: TASK,
                task_id: OTHER,
                source: why === "writer" ? "writer_generated" : "chapter_revert"
              };
      return Promise.resolve(f.versionRead());
    };
    expect((await f.save(true)).kind).toBe("read_failed");
    expect(f.copies.backup).toEqual(backup);
  });
  it.each(["first", "mark", "publish", "same", "backup", "later", "newHead"] as const)(
    "服务器已成功，本机不可替换 %s",
    async (reason) => {
      const sync = await f.start();
      sync.change(changed);
      if (reason === "first") f.env.fault = "quota";
      if (reason === "mark")
        f.handler = (w) => {
          f.env.fault = "quota";
          return Promise.resolve(f.committed(w));
        };
      f.refresh = () => {
        if (reason === "publish") f.env.fault = "quota";
        if (reason === "same")
          copies(f.store.checkpoint(f.lease, { expected: f.copies, input: { ...input, content: changed } }));
        if (reason === "backup") copies(f.store.delete(f.lease, f.copies, "backup"));
        if (reason === "later") f.draft = { ...d.current, draft_revision: 7 };
        if (reason === "newHead")
          f.changes = { ...f.changes, revision: 9, git_ref: SHA, content_markdown: official };
        return Promise.resolve(f.versionRead());
      };
      expect(await f.save()).toMatchObject({ kind: "succeeded", backedUp: false });
      expect(f.copies.backup).toEqual(reason === "backup" ? null : backup);
      if (reason !== "first") expect(f.copies.working?.content).toBe(changed);
      expect(f.commands).toHaveLength(1);
      expect(sync.getSnapshot().kind).toBe("stopped");
    }
  );
  it.each(["send", "read", "replay"])("旧页在 %s 中被接手，迟到响应不能标记新稿", async (when) => {
    await f.open(d.absent, pending, { latest_review: report });
    const post = blocked<ChapterVersionResource>(),
      read = blocked<VersionRead>();
    if (when === "read") f.refresh = () => read.promise;
    else
      f.reply = () =>
        when === "replay" && f.commands.length === 1 ? Promise.reject(new Error()) : post.promise;
    let result: Promise<unknown> = f.save(true);
    await tick();
    if (when === "replay") {
      result = f.controller.reconcile(f.unknown);
      await tick();
    }
    const op = f.commands[0];
    if (!op) throw new Error("没有请求");
    const version = f.commitPublish(op),
      seen = f.versionRead();
    f.lease.release();
    await tick();
    const next = f.env.store();
    const lease = await take(next.lock);
    try {
      copies(
        next.checkpoint(lease, { expected: copies(next.read()), input: { ...input, content: "后来者" } })
      );
      const bytes = f.raw;
      post.finish(version);
      read.finish(seen);
      await result;
      expect(f.controller.state.kind).toBe("stopped");
      expect(f.retired).toEqual([op]);
      expect(f.raw).toBe(bytes);
      expect(copies(next.read()).backup).toEqual(backup);
      expect(copies(next.read()).working?.content).toBe("后来者");
    } finally {
      lease.release();
    }
  });
});

describe("#213 首审 读回也须证明完成了本次送审", () => {
  it.each(["old", "missing", "status", "ref", "version"] as const)(
    "只高一版但不是合法新报告 %s，不能清理",
    async (why) => {
      await f.start();
      f.fast = true;
      f.refresh = () => {
        if (why === "old") f.changes.latest_review = report;
        if (why === "missing") delete f.changes.latest_review;
        if (why === "ref" && f.changes.latest_review)
          f.changes.latest_review = { ...f.changes.latest_review, reviewed_git_ref: BASE };
        if (why === "version" && f.changes.latest_review)
          f.changes.latest_review = { ...f.changes.latest_review, reviewed_chapter_revision: 6 };
        if (why === "status") f.changes.status = "APPROVED";
        return Promise.resolve(f.versionRead());
      };
      expect((await f.save(true)).kind).toBe("read_failed");
      expect(f.copies.working?.content).toBe(official);
      expect(f.copies.backup).toEqual(backup);
    }
  );
  it("更高的真实后续决定仍可接受", async () => {
    await f.start();
    f.fast = true;
    f.refresh = () => {
      f.changes.status = "APPROVED";
      f.changes.revision = 10;
      return Promise.resolve(f.versionRead());
    };
    expect(await f.save(true)).toMatchObject({
      kind: "succeeded",
      backedUp: true,
      publication: { revision: 10, status: "APPROVED" }
    });
  });
});

it("#213 二审 单靠已同步工作稿和推算的版本号不能生成发布备份", async () => {
  const sync = await f.start();
  sync.change(changed);
  const saved = await sync.force(f.edit);
  const hold = sync.hold(f.state);
  if (!saved || !hold) throw new Error("缺少已同步的工作稿");
  const next = { chapter_revision: 8, draft_revision: 6, base_git_ref: BASE };
  expect(hold.published(saved, next)).toBe(false);
  expect(f.copies.working?.content).toBe(changed);
  expect(f.copies.backup).toEqual(backup);
  expect(hold.active()).toBe(true);
  hold.resume();
  expect((await f.save()).kind).toBe("succeeded");
});
