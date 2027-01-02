// @vitest-environment jsdom
// @vitest-environment-options {"url":"http://nm-0123456789abcdef0123456789abcdef.localhost:31415/projects"}

/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：由章节页面实际发起编辑、采纳和生成，跨过 Worker、网关与写作机适配层再核对界面。
 */
import { screen } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { WEB_CSRF, WEB_WORKER, WEB_LOGIN, WEB_ME } from "@narrative-maestro/shared";
import { authorRoute, browserBinding } from "../../apps/api/src/cli/web-adapter.ts";
import { loadAppConfig } from "../../apps/api/src/config/env.ts";
import { workbenchFetch } from "../../apps/web/src/api/workbench.ts";
import { parseIdempotencyKey } from "../../apps/web/src/api/idempotency.ts";
import { sendDirectorMessage } from "../../apps/web/src/features/director/api.ts";
import {
  DIRECTOR_FINAL_REPLAY_HEADER,
  DIRECTOR_FINAL_REPLAY_VALUE,
  createUuidV7
} from "@narrative-maestro/shared";
import { readLatest } from "../../apps/web/src/features/editor/proposal-api.ts";
import {
  editorAuth,
  setupEditorRoute,
  editorFixture,
  click,
  change,
  savedLocal
} from "../helpers/editor-session.ts";
import { mountChapterWorkspace } from "../helpers/chapter-workspace.ts";
import {
  CHAPTER,
  PROJECT,
  writerChapter,
  writerRule,
  writerOperation,
  writerReviewed
} from "../helpers/writer-fixture.ts";
import {
  writerJson,
  writerFailure,
  planReply,
  writerLive,
  writerSuccess,
  writerStream
} from "../helpers/writer-stream.ts";
import { draftSamples } from "../helpers/draft-fixture.ts";
import { withWorkbenchLink, loopbackFetch } from "../helpers/workbench-link.ts";
import { workbenchWorker } from "../helpers/workbench-worker.ts";

vi.mock("../../apps/web/src/features/auth/provider.tsx", () => ({ useAuthSession: () => editorAuth }));
setupEditorRoute();
const base = "/api/v1/chapters/" + CHAPTER;
const owner = {
  instance: "test",
  tenant: "space",
  account: "author",
  device: "desktop",
  fingerprint: "test",
  generation: "one"
};
let active: MessagePort | undefined;
class TestWorker extends EventTarget {
  constructor(path: string, opts: WorkerOptions) {
    super();
    expect([path, opts.type]).toEqual([WEB_WORKER, "module"]);
  }
  get port() {
    if (!active) throw Error("页面已关闭");
    return active;
  }
}

type Serve = Parameters<typeof mountChapterWorkspace>[0];
async function throughWorkbench(serve: Serve, run: (observed: string[]) => Promise<void>) {
  const observed: string[] = [];
  const webAuthor = editorAuth.state.session;
  const { session } = loadAppConfig({ NODE_ENV: "test" });
  const api = async (req: Request) => {
    const url = new URL(req.url);
    const path = url.pathname + url.search;
    browserBinding(req, (token, binding) => {
      expect([token, binding]).toEqual(["s".repeat(43), owner]);
      return Promise.resolve({ webSessionCurrent: () => true });
    });
    if (path === WEB_LOGIN) {
      const reply = writerJson({ user_id: webAuthor.user.id });
      reply.headers.append("set-cookie", session.cookieName + "=" + "s".repeat(43));
      reply.headers.append("set-cookie", session.csrfCookieName + "=" + "x".repeat(43));
      return reply;
    }
    if (path === WEB_ME) return writerJson(webAuthor);
    observed.push(req.method + " " + path);
    if (path === WEB_CSRF) {
      const csrf = (req.headers.has("cookie") ? "x" : "a").repeat(43);
      const result = writerJson({ csrf_token: csrf });
      result.headers.set("set-cookie", session.csrfCookieName + "=" + csrf);
      return result;
    }
    return serve(path, {
      method: req.method,
      headers: req.headers,
      signal: req.signal,
      ...(req.method !== "GET" && { body: await req.text() })
    });
  };
  const parts = (["GET", "POST", "PATCH"] as const).map((method) => authorRoute(method, api, session));
  await withWorkbenchLink(
    parts,
    () => owner,
    async ({ site }) => {
      const ports = workbenchWorker(loopbackFetch(site))();
      active = ports.port1;
      vi.stubGlobal("SharedWorker", TestWorker);
      vi.stubGlobal("isSecureContext", true);
      try {
        expect((await workbenchFetch(WEB_LOGIN, { method: "POST", body: "{}" })).status).toBe(200);
        expect((await workbenchFetch(WEB_ME, {})).status).toBe(200);
        await run(observed);
      } finally {
        active = undefined;
        ports.port1.close();
        ports.port2.close();
      }
    }
  );
}

it.each([
  ["llm.gateway_circuit_tripped", 503, "failed_final", true],
  ["system.unknown", 500, "failed_final", true],
  ["system.unknown", 500, "failed_final, failed_final", false],
  ["llm.gateway_circuit_tripped", 503, "pending", false]
] as const)("跨机 Director 同号失败只认专属回执 %s %i %s", async (code, status, proof, confirmed) => {
  const path = "/api/v1/projects/" + PROJECT + "/director/messages";
  const serve: Serve = (target, init) => {
    const r = writerFailure(code, status);
    expect(new Headers(init.headers).has(DIRECTOR_FINAL_REPLAY_HEADER)).toBe(false);
    r.headers.set(DIRECTOR_FINAL_REPLAY_HEADER, proof);
    if (target !== path) r.headers.set("x-private", "forbidden");
    return r;
  };
  await throughWorkbench(serve, async (seen) => {
    const traceId = createUuidV7();
    const outcome = await sendDirectorMessage(
      PROJECT,
      { client_message_id: createUuidV7(), content: "虚构测试", response_mode: "sync" },
      { traceId, idempotencyKey: parseIdempotencyKey(`director.message.create:${createUuidV7()}`) }
    ).catch((e: unknown) => e);
    expect(outcome).toMatchObject({ errorCode: code, directorFinalReplay: confirmed ? true : undefined });
    expect(seen.filter((s) => s === "POST " + path)).toHaveLength(1);
    const fields = { [DIRECTOR_FINAL_REPLAY_HEADER]: DIRECTOR_FINAL_REPLAY_VALUE };
    const other = await workbenchFetch(base + "/draft", { method: "PATCH", headers: fields, body: "{}" });
    expect(other.headers.get(DIRECTOR_FINAL_REPLAY_HEADER)).toBeNull();
    expect(other.headers.get("x-private")).toBeNull();
  });
});

it.each(["BACKLOG", "DRAFTING"] as const)(
  "工作台从 %s 核实资格后打开手写，保存和采纳查询分别使用原契约",
  async (status) => {
    const t = editorFixture(draftSamples.absent, {
      status,
      draft_substate: status === "BACKLOG" ? null : "paused",
      revision: 7,
      git_ref: null
    });
    const serve: Serve = (path, init) =>
      path === base + "/workbench?include_adoptions=true"
        ? writerJson({ ...t.workbench(), last_adoption: null })
        : t.serve(path, init);
    await throughWorkbench(serve, async (seen) => {
      await t.open();
      await click(status === "BACKLOG" ? "开始写作" : "核实后手写");
      await click("显示格式标记");
      expect(seen).toContain("GET " + base + "/workbench?include_draft_eligibility=true");
      expect(t.eligibility).toHaveBeenCalledOnce();
      change("试验文字。");
      await click("保存工作稿");
      expect(await screen.findByText(/草稿已保存到作品/u)).toBeVisible();
      expect(savedLocal()?.working?.sync_status).toBe("synced_to_l2");
      expect(t.writes).toHaveLength(1);
      await expect(
        readLatest({ chapterId: CHAPTER, projectId: PROJECT }, new AbortController().signal)
      ).resolves.toBeNull();
      expect(seen).toContain("GET " + base + "/workbench?include_adoptions=true");
      const count = seen.length;
      await expect(
        workbenchFetch(base + "/workbench?include_adoptions=true&include_draft_eligibility=true", {
          method: "GET"
        })
      ).rejects.toThrow();
      expect(seen).toHaveLength(count);
    });
  }
);
it("工作台生成争锁保留 423，章节页面说明正在生成且不重投", async () => {
  const serve: Serve = (path, init) => {
    if (path.endsWith("/plan")) return planReply(writerRule());
    if (init.method === "POST") return writerFailure("chapter.streaming_locked", 423);
    return writerJson(writerChapter());
  };
  await throughWorkbench(serve, async (seen) => {
    await mountChapterWorkspace(serve);
    await click("生成章节");
    expect(await screen.findByText(/章节正在生成中/u)).toBeVisible();
    expect(seen.filter((p) => p.startsWith("POST"))).toEqual(["POST " + base + "/generate"]);
    expect(screen.queryByText(/无法确定是否|连接中断/u)).toBeNull();
  });
});

it("跨工作台完成前断流，页面先回读状态再凭原号查回唯一终态", async () => {
  const posts: { trace: string; key: string; body: RequestInit["body"] }[] = [];
  let current = writerChapter();
  const serve: Serve = (path, init) => {
    if (path.endsWith("/plan")) return planReply(writerRule());
    if (init.method === "POST") {
      const headers = new Headers(init.headers);
      const trace = headers.get("x-trace-id"),
        key = headers.get("idempotency-key");
      if (!trace || !key) throw Error("丢失生成身份");
      posts.push({ trace, key, body: init.body });
      const op = writerOperation();
      const identity = { ...op.identity, traceId: trace };
      current = writerReviewed();
      return posts.length === 1
        ? writerStream(...writerLive({ ...op, identity }, "success").slice(0, 3))
        : writerStream(...writerSuccess({ ...op, identity }));
    }
    return writerJson(
      path.endsWith("include_content=true") ? { ...current, content_markdown: "已核实的版本" } : current
    );
  };
  await throughWorkbench(serve, async (seen) => {
    await mountChapterWorkspace(serve);
    await click("生成章节");
    expect(await screen.findByText("已核实的版本", {}, { timeout: 4000 })).toBeVisible();
    expect(screen.queryByText("临时预览")).toBeNull();
    expect(posts).toHaveLength(2);
    expect(posts[1]).toEqual(posts[0]);
    const action = "POST " + base + "/generate";
    expect(seen.slice(seen.indexOf(action) + 1, seen.lastIndexOf(action))).toContain(
      "GET " + base + "?include_content=false"
    );
  });
});
