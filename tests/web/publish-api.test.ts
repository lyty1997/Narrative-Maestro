/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：沿实际 HTTP、规则与两种章节缓存验证发布和审核交接。
 */

import {
  createUuidV7,
  ChapterPublishRequestSchema,
  DraftPatchRequestSchema,
  type ChapterResource,
  type DraftResource
} from "@narrative-maestro/shared";
import { afterEach, beforeEach, describe, it, expect, vi } from "vitest";
import { disposeDefaultAuthEpochCoordinator } from "../../apps/web/src/api/browser-auth-epoch-platform.ts";
import { createAppQueryClient } from "../../apps/web/src/api/query-policy.ts";
import { qk } from "../../apps/web/src/api/query-keys.ts";
import { createSessionQueryClientOwner } from "../../apps/web/src/api/session-query-client.ts";
import { PublishController } from "../../apps/web/src/features/editor/publish.ts";
import { createPublishPorts } from "../../apps/web/src/features/editor/publish-authority.ts";
import { currentReviewPair } from "../../apps/web/src/features/reviewer/decision-authority.ts";
import { PublishFixture } from "../helpers/publish.ts";
import { official } from "../helpers/editor-startup.ts";
import { historyReply, BASE } from "../helpers/versions.ts";
import { api, info, body, draft, history, report, receipt, route } from "../helpers/revert.ts";
import { createDraftQuery } from "../../apps/web/src/features/editor/draft-query.ts";
import { DraftSync } from "../../apps/web/src/features/editor/draft-sync.ts";
import { resolveEditorStartup } from "../../apps/web/src/features/editor/startup.ts";
import { blocked } from "../helpers/draft-sync.ts";
import { draftSamples as d } from "../helpers/draft-fixture.ts";
import { partition, take } from "../helpers/local-drafts.ts";
import { CHAPTER, OTHER, TASK, PROJECT, RULE, SHA, writerRule } from "../helpers/writer-fixture.ts";
import { planReply, writerJson, writerFailure } from "../helpers/writer-stream.ts";

const publish = api + "/publish";
const rules = "/api/v1/chapters/" + CHAPTER + "/plan";
const draftKey = qk.chapterDraft(CHAPTER);
const detail = qk.chapter(CHAPTER, true),
  metadata = qk.chapter(CHAPTER, false);
function setup() {
  const f = new PublishFixture();
  const owner = createSessionQueryClientOwner(() => createAppQueryClient("browser"));
  const { client } = owner.getSnapshot();
  const query = createDraftQuery(client, partition);
  const wire: { method: string; path: string; body: string; headers: Headers }[] = [];
  const csrf = vi.fn((): Response | Promise<Response> => writerJson({ csrf_token: "fixture" }));
  const rule = vi.fn((): Response | Promise<Response> => planReply(f.rule));
  const versions = vi.fn((): Response | Promise<Response> => historyReply(f.history));
  const read = vi.fn((): Response | Promise<Response> => writerJson(f.draft));
  const patch = vi.fn((data: string): Response | Promise<Response> =>
    writerJson(
      f.committed({
        chapterId: CHAPTER,
        traceId: createUuidV7(),
        body: DraftPatchRequestSchema.parse(JSON.parse(data))
      })
    )
  );
  const commit = (data: string, key: string) =>
    f.commitPublish({
      body: ChapterPublishRequestSchema.parse(JSON.parse(data)),
      identity: { idempotencyKey: key }
    });
  const post = vi.fn((data: string, key: string): Response | Promise<Response> => receipt(commit(data, key)));
  vi.stubGlobal("fetch", (path: string, init: RequestInit) => {
    if (path === "/api/auth/csrf") return csrf();
    const headers = new Headers(init.headers);
    const data = typeof init.body === "string" ? init.body : "";
    wire.push({ method: String(init.method), path, body: data, headers });
    if (path === info) return writerJson(f.snapshot().metadata);
    if (path === body) return writerJson(f.snapshot().chapter);
    if (path === draft && init.method === "GET") return read();
    if (path === draft && init.method === "PATCH") return patch(data);
    if (path.startsWith(rules)) return rule();
    if (path === history) return versions();
    if (path === publish && init.method === "POST") return post(data, headers.get("idempotency-key") ?? "");
    throw new Error("未约定请求");
  });
  let controller: PublishController | undefined;
  async function enter(changes: Partial<ChapterResource> = {}, initial: DraftResource = d.absent) {
    f.draft = initial;
    f.changes = { latest_review: report, ...changes };
    f.lease = await take(f.store.lock);
    const seen = await query.reread(f.lease.signal, createUuidV7());
    const start = resolveEditorStartup({
      ...seen,
      identity: partition,
      authorised: true,
      exclusive: true,
      local: f.store.read()
    });
    const sync = DraftSync.open(start, f.store, f.lease, query);
    if (!sync) throw new Error("没有编辑器");
    f.sync = sync;
    wire.length = 0;
    controller = new PublishController(sync, () => undefined, createPublishPorts(client));
    return { sync, command: controller };
  }
  async function prepare(text?: string, changes: Partial<ChapterResource> = {}) {
    const { sync, command } = await enter(changes);
    if (text !== undefined) sync.change(text);
    await command.request(f.state);
    const proposal = command.state;
    if (proposal.kind !== "confirming") throw new Error("未出现弹窗", { cause: proposal });
    return { proposal, command, sync };
  }
  async function cleanup() {
    controller?.dispose();
    f.close();
    query.release();
    client.clear();
    owner.getSnapshot().client.clear();
    await disposeDefaultAuthEpochCoordinator();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    vi.useRealTimers();
  }
  return {
    owner,
    f,
    wire,
    client,
    query,
    versions,
    rule,
    read,
    patch,
    post,
    commit,
    csrf,
    prepare,
    enter,
    cleanup
  };
}

let t: ReturnType<typeof setup>;
beforeEach(() => {
  vi.useFakeTimers();
  t = setup();
});
afterEach(async () => {
  await t.cleanup();
});

describe("#213 正文与审核资格", () => {
  it.each([true, false])("仅改一字后旧报告失效，原文对照保留资格，是否改动 %s", async (edit) => {
    const text = edit ? official.replace("山", "水") : official;
    const { proposal, command } = await t.prepare(text);
    expect(currentReviewPair(t.client, route)?.target.reportId).toBe(report.id);
    expect(t.wire).toHaveLength(1);
    expect(proposal.initialSubmit).toBe(false);
    await command.confirm(proposal, "一字", false);
    expect(command.state).toMatchObject({ kind: "succeeded", backedUp: true });
    expect(t.rule).toHaveBeenCalledTimes(2);
    expect(t.post).toHaveBeenCalledExactlyOnceWith(
      JSON.stringify({
        chapter_revision: 7,
        draft_revision: 5,
        base_git_ref: SHA,
        commit_message: "[author] edit: 一字",
        submit_for_review: false
      }),
      expect.stringMatching(/^chapter\.publish:/u)
    );
    expect(t.f.changes.latest_review).toEqual(report);
    if (edit) expect(currentReviewPair(t.client, route)).toBeNull();
    else expect(currentReviewPair(t.client, route)?.target.reportId).toBe(report.id);
    expect(t.client.getQueryData(metadata)).not.toHaveProperty("content_markdown");
    expect(t.client.getQueryData(detail)).toMatchObject({
      git_ref: edit ? BASE : SHA,
      content_markdown: text,
      draft_revision: 6,
      status: "USER_REVIEW"
    });
    expect(t.query.current(proposal.seen)).toBe(false);
    expect(t.client.getQueryState(draftKey)?.isInvalidated).not.toBe(false);
  });
});

describe("#213 真实出站与重放", () => {
  it("按确认关联送审，打开弹窗和出站前都回到原章核对", async () => {
    t.rule.mockImplementation(() =>
      planReply(writerRule({ volume_id: OTHER, chapter_number: 18 }), "confirmed")
    );
    const { proposal, command } = await t.prepare("关联后的正文");
    await command.confirm(proposal, "新版本", true);
    expect(command.state.kind).toBe("succeeded");
    expect(t.wire.filter((w) => w.path === rules)).toHaveLength(2);
    expect(JSON.parse(t.wire.find((w) => w.path === publish)?.body ?? "{}")).toMatchObject({
      review_rule_id: RULE,
      review_rule_revision: 7
    });
  });
  it.each([true, false])("B 已登记、无输入，明确重送，读取时审核已完成 %s", async (fast) => {
    const text = "- B\r\n- 𠮷\r\n";
    t.f.fast = fast;
    const first = t.f.history[0];
    if (!first) throw new Error("缺少版本");
    t.f.history[0] = { ...first, sha: BASE };
    const { proposal, command } = await t.prepare(undefined, { content_markdown: text, git_ref: BASE });
    expect(currentReviewPair(t.client, route)).toBeNull();
    expect(proposal.initialSubmit).toBe(false);
    await command.confirm(proposal, "原文重送", true);
    expect(command.state).toMatchObject({
      kind: "succeeded",
      backedUp: true,
      submitted: true,
      publication: { reused: true, status: fast ? "USER_REVIEW" : "REVIEWING", revision: fast ? 9 : 8 }
    });
    const method = t.wire.map((w) => w.method);
    expect(method).toEqual(["GET", "PATCH", "GET", "GET", "GET", "GET", "POST", "GET", "GET", "GET", "GET"]);
    const payload = t.wire.find((w) => w.method === "PATCH");
    expect(JSON.parse(payload?.body ?? "{}")).toMatchObject({
      chapter_revision: 7,
      draft_revision: 4,
      base_git_ref: BASE,
      draft_content_temp: text
    });
    expect(payload?.headers.has("idempotency-key")).toBe(false);
    const op = t.wire[6];
    expect(op?.headers.get("idempotency-key")).toMatch(/^chapter\.publish:/u);
    expect(op?.headers.get("x-csrf-token")).toBe("fixture");
    expect(JSON.parse(op?.body ?? "{}")).toEqual({
      chapter_revision: 7,
      draft_revision: 5,
      base_git_ref: BASE,
      commit_message: "[author] re-review: 原文重送",
      submit_for_review: true,
      review_rule_id: RULE,
      review_rule_revision: 7
    });
    const tail = t.wire.slice(7);
    expect(tail.map((x) => x.path).sort()).toEqual([info, body, draft, history].sort());
    expect(tail.map((x) => x.headers.get("x-trace-id"))).toEqual(
      Array(4).fill(op?.headers.get("x-trace-id"))
    );
    expect(t.f.copies.backup?.content).toBe(text);
    expect(t.f.history).toHaveLength(1);
    expect(currentReviewPair(t.client, route)?.target.reportId).toBe(fast ? OTHER : undefined);
  });
  it.each(["lost", "500", "csrf", "wrongChapter", "wrongMessage", "wrongSource", "malformed"] as const)(
    "首次响应 %s 只重放相同 key、trace、body",
    async (why) => {
      const { command, proposal } = await t.prepare("章节新内容");
      t.post.mockImplementationOnce((data, key) => {
        if (why === "csrf") return writerFailure("auth.csrf_invalid", 403);
        if (why === "500") return writerFailure("system.unknown", 500);
        const ok = t.commit(data, key);
        if (why === "lost") throw new TypeError();
        if (why === "malformed") return writerJson({ ...ok, unexpected: true });
        return receipt({
          ...ok,
          ...(why === "wrongChapter"
            ? { chapter_id: OTHER }
            : why === "wrongMessage"
              ? { message: "失配" }
              : { source: "writer" as const })
        });
      });
      await command.confirm(proposal, "测试", true);
      if (why !== "csrf") {
        const previous = command.state;
        if (previous.kind !== "unknown") throw new Error("未知结果未冻结");
        expect(t.f.copies.working?.content).toBe("章节新内容");
        expect(t.f.copies.backup).toBeNull();
        await vi.advanceTimersByTimeAsync(60001);
        expect(t.post).toHaveBeenCalledTimes(1);
        t.f.rule = null;
        await command.reconcile(previous);
      }
      expect(command.state.kind).toBe("succeeded");
      expect(t.rule).toHaveBeenCalledTimes(2);
      expect(t.patch).toHaveBeenCalledTimes(1);
      const posts = t.wire.filter((x) => x.method === "POST");
      expect(posts).toHaveLength(2);
      expect(posts[0]?.body).toBe(posts[1]?.body);
      for (const h of ["x-trace-id", "idempotency-key"])
        expect(posts[0]?.headers.get(h)).toBe(posts[1]?.headers.get(h));
      expect(t.f.results.size).toBe(1);
      expect(t.f.copies.working).toBeNull();
      expect(t.f.copies.backup?.content).toBe("章节新内容");
    }
  );
  it.each(["lost", "rejected", "conflict"])("无输入时 PATCH %s，零发布", async (why) => {
    const { command, proposal } = await t.prepare();
    t.patch.mockImplementationOnce(() => {
      if (why === "lost") throw new TypeError("响应丢失");
      if (why === "conflict")
        return Response.json(
          {
            error_code: "chapter.draft_revision_conflict",
            params: {},
            request_id: OTHER,
            trace_id: TASK,
            current: { ...d.known, draft_revision: 5 }
          },
          { status: 409 }
        );
      return writerFailure("chapter.edit_not_allowed", 422);
    });
    await command.confirm(proposal, "", true);
    expect(command.state.kind).toBe("failed");
    expect(t.post).not.toHaveBeenCalled();
    expect(t.f.copies.working?.content).toBe(official);
  });
});

describe("#213 请求各阶段的资格与读回", () => {
  it.each(["rule", "revision", "unavailable", "session", "draft", "chapter"] as const)(
    "同步成功后、首次保存版本前 %s，零 POST",
    async (reason) => {
      const { proposal, command } = await t.prepare("另一版");
      const gate = blocked<Response>();
      t.rule.mockImplementationOnce(() => gate.promise);
      const saving = command.confirm(proposal, "", true);
      await vi.advanceTimersByTimeAsync(0);
      try {
        expect(t.rule).toHaveBeenCalledTimes(2);
        if (reason === "session") t.f.lease.release();
        if (reason === "draft") t.client.setQueryData(draftKey, d.current);
        if (reason === "chapter") {
          t.f.changes = { ...t.f.changes, status: "APPROVED", revision: 8 };
          await t.query.reread(t.f.lease.signal, createUuidV7());
        }
      } finally {
        gate.finish(
          planReply(
            reason === "unavailable"
              ? null
              : writerRule(reason === "rule" ? { id: OTHER } : reason === "revision" ? { revision: 8 } : {})
          )
        );
      }
      await saving;
      expect(t.post).not.toHaveBeenCalled();
      expect(t.patch).toHaveBeenCalledOnce();
      expect(t.f.copies.working?.content).toBe("另一版");
      if (reason === "chapter") expect(t.f.state.kind).toBe("conflict");
    }
  );

  it.each(["lease", "rules", "draft", "revision"])("CSRF 重新预取期间 %s，禁止重发", async (reason) => {
    const { proposal, command } = await t.prepare("一");
    const gate = blocked<Response>();
    t.post.mockImplementationOnce(() => {
      t.csrf.mockImplementationOnce(() => gate.promise);
      return writerFailure("auth.csrf_invalid", 403);
    });
    const saving = command.confirm(proposal, "", false);
    await vi.advanceTimersByTimeAsync(0);
    try {
      expect(t.post).toHaveBeenCalledOnce();
      if (reason === "lease") t.f.lease.release();
      if (reason === "rules")
        await t.client.invalidateQueries({ queryKey: qk.rulesRoot(PROJECT), refetchType: "none" });
      if (reason === "draft") t.client.setQueryData(draftKey, d.current);
      if (reason === "revision") {
        t.f.changes = { ...t.f.changes, revision: 8, status: "APPROVED" };
        await t.query.reread(t.f.lease.signal, createUuidV7());
      }
    } finally {
      gate.finish(writerJson({ csrf_token: "changed" }));
    }
    await saving;
    expect(t.post).toHaveBeenCalledOnce();
    expect(t.f.copies.working?.content).toBe("一");
    expect(t.f.copies.backup).toBeNull();
  });

  it.each(["missing", "forged", "remnant", "wrongDraft", "unknown"])(
    "读回 %s 不接受，重试不再提交",
    async (reason) => {
      const { proposal, command } = await t.prepare("新正文");
      t.post.mockImplementationOnce((data, key) => {
        const version = t.commit(data, key);
        if (reason === "missing") t.versions.mockImplementationOnce(() => historyReply([]));
        if (reason === "forged")
          t.versions.mockImplementationOnce(() => historyReply([{ ...version, author_user_id: OTHER }]));
        if (reason === "remnant")
          t.read.mockImplementationOnce(() => writerJson({ ...t.f.draft, draft_base_chapter_revision: 7 }));
        if (reason === "wrongDraft")
          t.read.mockImplementationOnce(() => writerJson({ ...d.current, draft_revision: 6 }));
        if (reason === "unknown")
          t.read.mockImplementationOnce(() => {
            throw new TypeError();
          });
        return receipt(version);
      });
      await command.confirm(proposal, "", false);
      const previous = command.state;
      if (previous.kind !== "read_failed") throw new Error("未保留待核实回执");
      expect(t.f.copies.working?.content).toBe("新正文");
      expect(t.f.copies.backup).toBeNull();
      await command.recheck(previous);
      expect(command.state.kind).toBe("succeeded");
      expect(t.versions).toHaveBeenCalledTimes(2);
      expect(t.post).toHaveBeenCalledOnce();
      expect(t.f.copies.backup?.content).toBe("新正文");
    }
  );
});

describe("#213 首审 权属、跨期命令与在途交接", () => {
  it.each(["confirm", "unknown", "reading", "sending"] as const)(
    "缓存持有人先退役 %s，立即撤销旧命令和等待",
    async (when) => {
      const { command, proposal } = await t.prepare();
      const gate = blocked<Response>();
      if (when === "sending") t.post.mockImplementationOnce(() => gate.promise);
      if (when === "unknown")
        t.post.mockImplementationOnce(() => {
          throw new TypeError();
        });
      if (when === "reading") t.versions.mockImplementationOnce(() => gate.promise);
      const first = when === "confirm" ? Promise.resolve() : command.confirm(proposal, "", true);
      await vi.advanceTimersByTimeAsync(0);
      const bytes = t.f.raw,
        previous = command.state;
      t.owner.rotateSession();
      try {
        if (previous.kind === "unknown") await command.reconcile(previous);
        else if (previous.kind === "confirming") await command.confirm(previous, "", true);
        expect(t.post).toHaveBeenCalledTimes(when === "confirm" ? 0 : 1);
        expect(command.state.kind).toBe("stopped");
      } finally {
        gate.finish(writerFailure("system.unknown", 500));
        await first;
      }
      expect(t.f.raw).toBe(bytes);
    }
  );
  it.each([OTHER, null])("新建作者版本的作者与原始权限不符 %s", async (author) => {
    const { command, proposal } = await t.prepare("新正文");
    t.post.mockImplementationOnce((data, key) => {
      const wrong = { ...t.commit(data, key), author_user_id: author };
      t.f.history[0] = wrong;
      return receipt(wrong);
    });
    await command.confirm(proposal, "", false);
    expect(t.f.copies.working?.content).toBe("新正文");
    expect(t.f.copies.backup).toBeNull();
  });
  it("已知草稿代次在读回中时，确认应复用同一输入的在途保存", async () => {
    const { command, proposal } = await t.prepare("新输入");
    const gate = blocked<Response>();
    t.read.mockImplementationOnce(() => gate.promise);
    await vi.advanceTimersByTimeAsync(5000);
    expect(t.f.state.kind).toBe("saving");
    const sent = command.confirm(proposal, "", false);
    await vi.advanceTimersByTimeAsync(0);
    expect(t.patch).toHaveBeenCalledOnce();
    gate.finish(writerJson(t.f.draft));
    await sent;
    expect(t.post).toHaveBeenCalledOnce();
    expect(command.state.kind).toBe("succeeded");
  });
});

it.each([false, true])("#213 二审 正式版读取证明在确认前被撤回 %s 不强制写入", async (content) => {
  const { command, proposal } = await t.prepare();
  const before = t.f.raw;
  await t.client.invalidateQueries({
    queryKey: qk.chapter(CHAPTER, content),
    exact: true,
    refetchType: "none"
  });
  await command.confirm(proposal, "", true);
  expect(command.state.kind).toBe("failed");
  expect(t.patch).not.toHaveBeenCalled();
  expect(t.post).not.toHaveBeenCalled();
  expect(t.f.raw).toBe(before);
});
