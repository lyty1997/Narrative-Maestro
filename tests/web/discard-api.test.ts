/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：沿真实请求、会话与缓存管线验证丢弃的键、正文、读取边界和退出时机。
 */

import { createUuidV7, type DraftResource } from "@narrative-maestro/shared";
import { afterEach, beforeEach, describe, it, expect, vi } from "vitest";
import { disposeDefaultAuthEpochCoordinator } from "../../apps/web/src/api/browser-auth-epoch-platform.ts";
import { createAppQueryClient } from "../../apps/web/src/api/query-policy.ts";
import { qk } from "../../apps/web/src/api/query-keys.ts";
import { createSessionQueryClientOwner } from "../../apps/web/src/api/session-query-client.ts";
import { DiscardController } from "../../apps/web/src/features/editor/discard.ts";
import { createDraftQuery } from "../../apps/web/src/features/editor/draft-query.ts";
import { DraftSync } from "../../apps/web/src/features/editor/draft-sync.ts";
import { resolveEditorStartup } from "../../apps/web/src/features/editor/startup.ts";
import { blocked, DraftFixture } from "../helpers/draft-sync.ts";
import { draftSamples as d } from "../helpers/draft-fixture.ts";
import { partition, take } from "../helpers/local-drafts.ts";
import { CHAPTER, OTHER, TASK } from "../helpers/writer-fixture.ts";
import { writerJson, writerFailure } from "../helpers/writer-stream.ts";

const root = "/api/v1/chapters/" + CHAPTER;
const discard = root + "/draft/discard";
const empty = { ...d.absent, draft_revision: 5 };
const result = { chapter_id: CHAPTER, draft_revision: 5, discarded: true, has_unpublished_draft: false };
const draftKey = qk.chapterDraft(CHAPTER);
const detail = qk.chapter(CHAPTER, true);
const metadata = qk.chapter(CHAPTER, false);
function setup() {
  const f = new DraftFixture();
  const owner = createSessionQueryClientOwner(() => createAppQueryClient("browser"));
  const { client } = owner.getSnapshot();
  const query = createDraftQuery(client, partition);
  const wire: { headers: Headers; path: string; method: string; body: RequestInit["body"] }[] = [];
  const csrf = vi.fn((): Response | Promise<Response> => writerJson({ csrf_token: "fixture" }));
  const read = vi.fn((): Response | Promise<Response> => writerJson(f.draft));
  const submit = vi.fn((): Response | Promise<Response> => {
    const had = f.draft.has_unpublished_draft;
    if (had) f.draft = empty;
    return writerJson({ ...result, discarded: had, draft_revision: f.draft.draft_revision });
  });
  vi.stubGlobal("fetch", (path: string, init: RequestInit) => {
    if (path === "/api/auth/csrf") return csrf();
    wire.push({ path, method: String(init.method), headers: new Headers(init.headers), body: init.body });
    if (path === root + "?include_content=false") return writerJson(f.snapshot().metadata);
    if (path === root + "?include_content=true") return writerJson(f.snapshot().chapter);
    if (path === root + "/draft" && init.method === "GET") return read();
    if (path === discard && init.method === "POST") return submit();
    throw new Error("未预期的请求");
  });
  let command: DiscardController | undefined;
  async function enter(draft: DraftResource = d.known) {
    f.draft = draft;
    f.lease = await take(f.store.lock);
    const seen = await query.reread(f.lease.signal, createUuidV7());
    const start = resolveEditorStartup({
      ...seen,
      authorised: true,
      exclusive: true,
      identity: partition,
      local: f.store.read()
    });
    const sync = DraftSync.open(start, f.store, f.lease, query);
    if (!sync) throw new Error("没有编辑器");
    f.sync = sync;
    if (f.state.kind === "ready") {
      sync.change("未上传的私有工作稿");
      sync.checkpoint();
    }
    wire.length = 0;
    command = new DiscardController(sync, () => undefined);
    command.request(f.state);
    const previous = command.state;
    if (previous.kind !== "confirming") throw new Error("未显示丢弃确认");
    return { sync, command, previous };
  }
  async function cleanup(): Promise<void> {
    command?.dispose();
    f.close();
    query.release();
    client.clear();
    owner.getSnapshot().client.clear();
    await disposeDefaultAuthEpochCoordinator();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    vi.useRealTimers();
  }
  return { f, client, owner, wire, csrf, submit, read, query, enter, cleanup };
}
let t: ReturnType<typeof setup>;
beforeEach(() => {
  vi.useFakeTimers();
  t = setup();
});
afterEach(async () => {
  await t.cleanup();
});

describe("#212 序列化丢弃和权威读回", () => {
  it.each([d.known, d.absent, d.empty, d.unknown])(
    "仅发送草稿版本，使用同一 trace 贯穿三次权威 GET %#",
    async (draft) => {
      const { command, previous } = await t.enter(draft);
      await command.confirm(previous);
      expect(command.state.kind).toBe("succeeded");
      expect(t.wire.map((w) => w.method + " " + w.path)).toEqual([
        "POST " + discard,
        "GET " + root + "?include_content=false",
        "GET " + root + "?include_content=true",
        "GET " + root + "/draft"
      ]);
      const [out] = t.wire;
      expect(out?.body).toBe('{"draft_revision":4}');
      expect(out?.headers.get("x-csrf-token")).toBe("fixture");
      expect(out?.headers.get("idempotency-key")).toMatch(/^chapter\.draft\.discard:/u);
      expect(t.wire.slice(1).every((w) => !w.headers.has("idempotency-key"))).toBe(true);
      expect(t.client.getQueryData(draftKey)).toEqual(draft.has_unpublished_draft ? empty : d.absent);
      expect(t.client.getQueryData(metadata)).not.toHaveProperty("content_markdown");
      expect(t.client.getQueryData(detail)).not.toHaveProperty("draft_content_temp");
      expect(t.f.copies.working).toBeNull();
      expect(new Set(t.wire.map((w) => w.headers.get("x-trace-id"))).size).toBe(1);
    }
  );

  it.each(["csrf", "afterCommit", "broken", "server"])(
    "真实传输故障 %s 沿用原请求且不自动重发",
    async (fault) => {
      const { command, previous } = await t.enter();
      const bytes = t.f.raw;
      t.submit.mockImplementationOnce(() => {
        if (fault === "csrf") return writerFailure("auth.csrf_invalid", 403);
        if (fault === "server") return writerFailure("system.unknown", 500);
        t.f.draft = empty;
        if (fault === "broken") return writerJson({ ...result, draft_session_id: OTHER });
        throw new TypeError("丢失响应");
      });
      await command.confirm(previous);
      if (fault !== "csrf") {
        const again = command.state;
        if (again.kind !== "unknown") throw new Error("未知结果没有冻结");
        await vi.advanceTimersByTimeAsync(61000);
        expect(t.wire).toHaveLength(1);
        expect(t.f.raw).toBe(bytes);
        t.submit.mockImplementationOnce(() => {
          t.f.draft = empty;
          return writerJson(result);
        });
        await command.reconcile(again);
      }
      expect(command.state.kind).toBe("succeeded");
      const posts = t.wire.filter((w) => w.method === "POST");
      expect(posts).toHaveLength(2);
      expect(posts[0]?.body).toEqual(posts[1]?.body);
      for (const key of ["x-trace-id", "idempotency-key"])
        expect(posts[0]?.headers.get(key)).toBe(posts[1]?.headers.get(key));
      expect(t.f.copies.working).toBeNull();
    }
  );

  it("409 current 不能当成成功，即使 GET 确已无稿", async () => {
    const { command, previous } = await t.enter();
    const bytes = t.f.raw;
    t.submit.mockImplementationOnce(() => {
      t.f.draft = empty;
      return Response.json(
        {
          error_code: "chapter.draft_revision_conflict",
          params: {},
          request_id: OTHER,
          trace_id: TASK,
          current: { ...d.known, draft_content_temp: "冲突快照" }
        },
        { status: 409 }
      );
    });
    await command.confirm(previous);
    expect(command.state.kind).toBe("failed");
    expect(t.f.state.conflict?.current.draft).toEqual(empty);
    expect(t.f.state.conflict?.work?.content).toBe("未上传的私有工作稿");
    expect(t.f.raw).toBe(bytes);
    expect(t.wire).toHaveLength(4);
  });

  it.each(["status", "newDraft", "credential", "lease"])("CSRF 预取后首次出站前再检查 %s", async (when) => {
    const { command, previous } = await t.enter();
    const bytes = t.f.raw;
    const wait = blocked<Response>();
    t.csrf.mockImplementationOnce(() => wait.promise);
    const posted = command.confirm(previous);
    await vi.advanceTimersByTimeAsync(0);
    try {
      expect(t.csrf).toHaveBeenCalledOnce();
      if (when === "status") {
        t.f.changes = { status: "APPROVED", revision: 8 };
        await t.query.reread(t.f.lease.signal, createUuidV7());
      }
      if (when === "newDraft") t.client.setQueryData(draftKey, d.current);
      if (when === "credential") t.f.authorised = false;
      if (when === "lease") t.f.lease.release();
    } finally {
      wait.finish(writerJson({ csrf_token: "delayed" }));
    }
    await posted;
    expect(t.submit).not.toHaveBeenCalled();
    expect(t.f.raw).toBe(bytes);
  });
  it("读回期间查询被接手，旧成功不得用失效快照清理本机稿", async () => {
    const { command, previous } = await t.enter();
    const bytes = t.f.raw;
    const wait = blocked<Response>();
    t.read.mockImplementationOnce(() => wait.promise);
    const posted = command.confirm(previous);
    await vi.advanceTimersByTimeAsync(0);
    expect(command.state.kind).toBe("checking");
    t.query.release();
    wait.finish(writerJson(empty));
    await posted;
    expect(command.state.kind).toBe("read_failed");
    expect(t.f.raw).toBe(bytes);
    expect(t.client.getQueryData(draftKey)).toBeUndefined();
  });
});

it("#213 同源检查 旧查询已退役时即使锁尚未释放也不能重放丢弃", async () => {
  const { command, previous } = await t.enter();
  t.submit.mockRejectedValueOnce(new TypeError());
  await command.confirm(previous);
  const uncertain = command.state;
  if (uncertain.kind !== "unknown") throw new Error("未保持意图");
  const before = t.f.raw;
  t.owner.rotateSession();
  await command.reconcile(uncertain);
  expect(t.submit).toHaveBeenCalledOnce();
  expect(t.f.raw).toBe(before);
  expect(command.state.kind).toBe("stopped");
});
