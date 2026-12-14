/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：沿真实请求策略和查询缓存核对保存、冲突、重读和认证失效。
 */

import { createUuidV7, DraftPatchRequestSchema, type DraftResource } from "@narrative-maestro/shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { disposeDefaultAuthEpochCoordinator } from "../../apps/web/src/api/browser-auth-epoch-platform.ts";
import { createAppQueryClient, QUERY_GC_TIME_MS } from "../../apps/web/src/api/query-policy.ts";
import { qk } from "../../apps/web/src/api/query-keys.ts";
import { createSessionQueryClientOwner } from "../../apps/web/src/api/session-query-client.ts";
import { readCurrentChapterDetail } from "../../apps/web/src/features/chapters/use-chapter-detail.ts";
import { createDraftQuery } from "../../apps/web/src/features/editor/draft-query.ts";
import { DraftSync } from "../../apps/web/src/features/editor/draft-sync.ts";
import { resolveEditorStartup } from "../../apps/web/src/features/editor/startup.ts";
import { blocked, DraftFixture } from "../helpers/draft-sync.ts";
import { draftSamples as d } from "../helpers/draft-fixture.ts";
import { official } from "../helpers/editor-startup.ts";
import { partition, take } from "../helpers/local-drafts.ts";
import { CHAPTER, OTHER, SHA, TASK } from "../helpers/writer-fixture.ts";
import { writerJson, writerFailure } from "../helpers/writer-stream.ts";

const key = qk.chapterDraft(CHAPTER);
const meta = qk.chapter(CHAPTER, false);
const body = qk.chapter(CHAPTER, true);
const chapter = "/api/v1/chapters/" + CHAPTER;
const seen = () => new AbortController().signal;
function setup() {
  const owner = createSessionQueryClientOwner(() => createAppQueryClient("browser"));
  const { client } = owner.getSnapshot();
  const f = new DraftFixture();
  const query = createDraftQuery(client, partition);
  const csrf = vi.fn((): Response | Promise<Response> => writerJson({ csrf_token: "test-csrf" }));
  const read = vi.fn((): Response | Promise<Response> => writerJson(f.draft));
  const wire: { headers: Headers; body: string }[] = [];
  const calls: string[] = [];
  const draftTraces: (string | null)[] = [];
  const write = vi.fn((data: string): Response | Promise<Response> =>
    writerJson(
      f.committed({
        chapterId: CHAPTER,
        traceId: createUuidV7(),
        body: DraftPatchRequestSchema.parse(JSON.parse(data))
      })
    )
  );
  vi.stubGlobal("fetch", (url: string, init: RequestInit) => {
    if (url === "/api/auth/csrf") return csrf();
    calls.push(String(init.method) + " " + url);
    if (url === chapter + "?include_content=false") return writerJson(f.snapshot().metadata);
    if (url === chapter + "?include_content=true") return writerJson(f.snapshot().chapter);
    if (url === chapter + "/draft") {
      if (init.method === "GET") {
        draftTraces.push(new Headers(init.headers).get("x-trace-id"));
        return read();
      }
      if (init.method === "PATCH" && typeof init.body === "string") {
        wire.push({ headers: new Headers(init.headers), body: init.body });
        return write(init.body);
      }
    }
    throw new Error("出现未约定的请求");
  });
  async function enter(draft: DraftResource = d.absent): Promise<DraftSync> {
    f.lease = await take(f.store.lock);
    f.draft = draft;
    const checked = await query.reread(f.lease.signal, createUuidV7());
    const start = resolveEditorStartup({
      ...checked,
      identity: partition,
      authorised: true,
      exclusive: true,
      local: f.store.read()
    });
    const sync = DraftSync.open(start, f.store, f.lease, query);
    if (!sync) throw new Error("未能用已读取快照启动");
    f.sync = sync;
    calls.length = 0;
    return sync;
  }
  return { owner, client, f, query, wire, calls, draftTraces, read, write, csrf, enter };
}
let t: ReturnType<typeof setup>;
beforeEach(() => {
  vi.useFakeTimers();
  t = setup();
});
afterEach(async () => {
  t.f.close();
  t.query.release();
  t.client.clear();
  t.owner.getSnapshot().client.clear();
  await disposeDefaultAuthEpochCoordinator();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe("#210 真实请求管线与 QueryClient", () => {
  it.each([d.absent, d.known, d.empty])("显式同步 %# 请求、三份缓存、精准草稿清理", async (draft) => {
    const sync = await t.enter(draft);
    expect(t.client.getQueryData(key)).toEqual(draft);
    const before = t.f.edit;
    const result = await sync.force(before);
    const [sent] = t.wire;
    if (!sent || !result) throw new Error("没有得到已核实的 PATCH");
    expect(sent.headers.get("x-csrf-token")).toBe("test-csrf");
    expect(sent.headers.get("idempotency-key")).toBeNull();
    expect(sent.headers.get("x-trace-id")).toBe(result.write.traceId);
    expect(t.draftTraces.at(-1)).toBe(result.write.traceId);
    expect(JSON.parse(sent.body)).toEqual(result.write.body);
    expect(result.write.body.draft_content_temp).toBe(draft.draft_content_temp ?? official);
    expect(t.calls).toEqual([
      "PATCH " + chapter + "/draft",
      "GET " + chapter + "?include_content=false",
      "GET " + chapter + "?include_content=true",
      "GET " + chapter + "/draft"
    ]);
    expect(t.client.getQueryData(key)).toEqual(t.f.draft);
    expect(t.f.draft.draft_revision).toBe(5);
    const metaValue = readCurrentChapterDetail(t.client, partition, false, "command");
    expect(metaValue).not.toHaveProperty("content_markdown");
    expect(metaValue).toMatchObject({ draft_revision: 5, revision: 7, has_unpublished_draft: true });
    expect(readCurrentChapterDetail(t.client, partition, true, "command")).toMatchObject({
      draft_revision: 5,
      content_markdown: official
    });
    expect(t.client.getQueryData(body)).not.toHaveProperty("draft_content_temp");
    expect(t.client.getQueryData(meta)).not.toHaveProperty("draft_content_temp");
    t.query.release();
    expect(t.client.getQueryData(key)).toBeUndefined();
    expect(t.client.getQueryData(body)).toHaveProperty("content_markdown", official);
    expect(sync.current(result)).toBe(false);
  });
  it("CSRF 只重放同一请求，按展示的原始依据明确采用", async () => {
    t.f.changes = { revision: 8 };
    const sync = await t.enter(d.unknown);
    const conflict = t.f.state.conflict;
    if (!conflict) throw new Error("缺少历史未知冲突");
    t.write.mockReturnValueOnce(writerFailure("auth.csrf_invalid", 403));
    const result = await sync.adopt(conflict, "l2");
    expect(result?.write.body).toMatchObject({
      chapter_revision: 8,
      base_git_ref: SHA,
      draft_revision: 4,
      adopt_current_base: true
    });
    expect(t.wire).toHaveLength(2);
    expect(t.wire[0]?.body).toBe(t.wire[1]?.body);
    expect(t.wire[0]?.headers.get("x-trace-id")).toBe(t.wire[1]?.headers.get("x-trace-id"));
    expect(t.f.copies.working).toMatchObject({
      chapter_revision: 8,
      draft_revision: 5,
      sync_status: "synced_to_l2"
    });
  });

  it("真实 409 的 current 只作错误证据，工作区只使用随后专用读取", async () => {
    const sync = await t.enter(d.known);
    t.write.mockImplementationOnce(() => {
      t.f.draft = d.current;
      t.f.changes = { ...t.f.changes, revision: 8, git_ref: d.current.draft_base_git_ref };
      return Response.json(
        {
          error_code: "chapter.draft_revision_conflict",
          params: {},
          request_id: OTHER,
          trace_id: TASK,
          current: { ...d.current, draft_content_temp: "冲突回执中的副本" }
        },
        { status: 409 }
      );
    });
    sync.change("我的内容");
    expect(await sync.force(t.f.edit)).toBeNull();
    expect(t.f.state.kind).toBe("conflict");
    expect(t.f.state.conflict?.current.draft).toEqual(d.current);
    expect(t.f.state.conflict?.work?.content).toBe("我的内容");
    expect(t.client.getQueryData(key)).toEqual(d.current);
    expect(t.write).toHaveBeenCalledTimes(1);
  });

  it.each([writerFailure("system.dependency_unavailable", 503), writerJson({}), new Response("{")])(
    "错误响应 %# 不自动重试，只核实一次",
    async (response) => {
      const sync = await t.enter();
      t.write.mockReturnValueOnce(response);
      expect(await sync.force(t.f.edit)).toBeNull();
      expect(t.f.state.kind).toBe("unknown");
      expect(t.write).toHaveBeenCalledTimes(1);
      expect(t.read).toHaveBeenCalledTimes(2);
      expect(t.f.copies.working).toMatchObject({ content: official, sync_status: "sync_failed" });
    }
  );
  it("CSRF 返回前失锁，实际零 PATCH", async () => {
    const sync = await t.enter();
    const token = blocked<Response>();
    t.csrf.mockReturnValueOnce(token.promise);
    sync.change("等待令牌");
    const received = sync.force(t.f.edit);
    await vi.advanceTimersByTimeAsync(0);
    expect(t.csrf).toHaveBeenCalledTimes(1);
    t.f.lease.release();
    token.finish(writerJson({ csrf_token: "late" }));
    expect(await received).toBeNull();
    await vi.advanceTimersByTimeAsync(0);
    expect(t.wire).toHaveLength(0);
    expect(t.read).toHaveBeenCalledTimes(1);
  });

  it("后来的草稿读取领先，过期读取不得降低版本", async () => {
    await t.enter();
    t.client.setQueryData(key, d.current);
    await expect(t.query.reread(seen(), createUuidV7())).rejects.toMatchObject({
      name: "DraftReadMismatchError"
    });
    expect(t.client.getQueryData(key)).toEqual(d.current);
    t.query.release();
    expect(t.client.getQueryData(key)).toEqual(d.current);
  });
  it("会话已轮换，迟到读取不交给新身份", async () => {
    await t.enter();
    const wait = blocked<Response>();
    t.read.mockReturnValueOnce(wait.promise);
    const reload = t.query.reread(seen(), createUuidV7());
    await vi.advanceTimersByTimeAsync(0);
    t.owner.rotateSession();
    wait.finish(writerJson(d.absent));
    await expect(reload).rejects.toThrow();
    expect(t.owner.getSnapshot().client.getQueryData(key)).toBeUndefined();
    expect(t.client.getQueryData(key)).toBeUndefined();
  });
});

describe("#210 二审 缓存与出站", () => {
  it("页面闲置超过浏览器查询回收周期后仍能按原基线同步，交还时解除保留", async () => {
    const sync = await t.enter(d.known);
    await vi.advanceTimersByTimeAsync(QUERY_GC_TIME_MS + 1);
    expect(t.calls).toEqual([]);
    expect(t.client.getQueryData(key)).toEqual(d.known);
    expect(sync.isProtected()).toBe(true);
    sync.change("回来继续");
    await vi.advanceTimersByTimeAsync(5000);
    expect(t.wire).toHaveLength(1);
    expect(t.f.state).toMatchObject({ kind: "ready", dirty: false });
    expect(t.client.getQueryData(key)).toHaveProperty("draft_revision", 5);
    await vi.advanceTimersByTimeAsync(QUERY_GC_TIME_MS + 1);
    expect(sync.isProtected()).toBe(true);
    sync.destroy();
    t.query.release();
    expect(t.client.getQueryData(key)).toBeUndefined();
    await vi.advanceTimersByTimeAsync(QUERY_GC_TIME_MS + 1);
    expect(t.client.getQueryData(meta)).toBeUndefined();
    expect(t.client.getQueryData(body)).toBeUndefined();
  });

  it("同内容交接不能复用旧页面资格，迟到 release 不删除新读取", async () => {
    const first = await t.enter(d.known);
    const old = t.f.state.snapshot;
    first.destroy();
    const next = createDraftQuery(t.client, partition);
    try {
      const fresh = await next.reread(seen(), createUuidV7());
      expect(fresh.draft).toEqual(d.known);
      expect(t.query.current(old)).toBe(false);
      t.query.release();
      expect(t.client.getQueryData(key)).toEqual(d.known);
      expect(next.current(old)).toBe(true);
    } finally {
      next.release();
    }
  });
  it("只在令牌预取期间发生新输入，真实网络不发送旧正文", async () => {
    const sync = await t.enter();
    const token = blocked<Response>();
    t.csrf.mockReturnValueOnce(token.promise);
    sync.change("旧");
    const saved = sync.force(t.f.edit);
    await vi.advanceTimersByTimeAsync(0);
    sync.change("新");
    token.finish(writerJson({ csrf_token: "later" }));
    expect(await saved).toBeNull();
    expect(t.wire).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(t.wire).toHaveLength(1);
    expect(t.f.draft.draft_content_temp).toBe("新");
    expect(t.f.copies.working?.content).toBe("新");
  });
  it("重读正文缺失或草稿不一致不能制造已确认的发布凭据", async () => {
    const sync = await t.enter();
    t.read.mockReturnValueOnce(writerJson(d.absent));
    sync.change("新版本");
    expect(await sync.force(t.f.edit)).toBeNull();
    expect(t.f.state.kind).toBe("unknown");
    expect(t.f.copies.working?.sync_status).toBe("sync_failed");
    await sync.check();
    expect(t.f.state.kind).toBe("ready");
    expect(t.client.getQueryData(key)).toEqual(t.f.draft);
    expect(t.wire).toHaveLength(1);
  });
  it("同一主版本下再次读到更早草稿，两个详情缓存也不能退回旧版本", async () => {
    await t.enter(d.current);
    t.f.draft = d.known;
    await expect(t.query.reread(seen(), createUuidV7())).rejects.toThrow();
    expect(t.client.getQueryData(meta)).toMatchObject({ draft_revision: 5 });
    expect(t.client.getQueryData(body)).toMatchObject({ draft_revision: 5 });
    expect(t.client.getQueryData(key)).toMatchObject({ draft_revision: 5 });
  });
  it("已结束的页面不等待悬挂的草稿读取，不晚写缓存", async () => {
    await t.enter();
    const wait = blocked<Response>();
    t.read.mockReturnValueOnce(wait.promise);
    const reload = t.query.reread(t.f.lease.signal, createUuidV7());
    await vi.advanceTimersByTimeAsync(0);
    const settled = expect(reload).rejects.toThrow();
    t.f.lease.release();
    t.query.release();
    await settled;
    wait.finish(writerJson(d.absent));
    await vi.advanceTimersByTimeAsync(0);
    expect(t.client.getQueryData(key)).toBeUndefined();
  });
});

it("#213 同源检查 缓存退役即停止旧页输入和保存，新会话不接收旧稿", async () => {
  const sync = await t.enter(d.known);
  sync.change("待保全");
  t.owner.rotateSession();
  expect(sync.change("旧页面继续输入")).toBe(false);
  await vi.advanceTimersByTimeAsync(61000);
  expect(t.wire).toHaveLength(0);
  expect(t.f.copies.working?.content).toBe("待保全");
  expect(t.owner.getSnapshot().client.getQueryData(key)).toBeUndefined();
  expect(t.f.lease.signal.aborted).toBe(true);
});
