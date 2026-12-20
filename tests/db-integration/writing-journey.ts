/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：从实际会话到异步候选查回，独立核对同一任务、费用和章稿的跨模块结果。
 */

import { z } from "zod";
import type { Hono } from "hono";
import { expect, vi } from "vitest";
import {
  createUuidV7 as uuid,
  AuthMeResponseSchema,
  ChapterResourceSchema,
  ProjectResourceSchema,
  DirectorMessageCreateResponseSchema,
  DirectorMessageResourceSchema,
  WritingResourceSchema
} from "@narrative-maestro/shared";
import {
  buildSystemDb,
  buildTenantDb,
  createPgTransactions,
  chapterStreamLeaseKey
} from "@narrative-maestro/core";
import { MockLlmProvider, LlmProviderError, type LlmProviderRequest } from "@narrative-maestro/llm";
import type { Container } from "../../apps/api/src/container.ts";
import type { AppEnv } from "../../apps/api/src/types.ts";
import { createBarrier } from "./director-fakes.ts";

interface Session {
  readonly cookie: string;
  readonly csrfToken: string;
}
interface TestApp {
  readonly container: Container;
  readonly app: Hono<AppEnv>;
  readonly login: () => Promise<Session>;
  readonly cleanup: (projectId: string) => void;
}
export const journeys = [
  "先交回",
  "先改稿",
  "首字前失联",
  "输出截断",
  "规划失联",
  "委托失效",
  "未派发",
  "交回前失权"
] as const;
type Journey = (typeof journeys)[number];
async function data<T>(r: Response, schema: z.ZodType<T>, status = 200): Promise<T> {
  expect(r.status).toBe(status);
  const envelope = z.object({ data: z.unknown() }).parse(await r.json());
  return schema.parse(envelope.data);
}
function headers(session: Session, key?: string): Record<string, string> {
  return {
    cookie: session.cookie,
    "content-type": "application/json",
    "x-csrf-token": session.csrfToken,
    ...(key ? { "idempotency-key": key } : {})
  };
}

async function book({ container, app, login, cleanup }: TestApp) {
  const left = await login(),
    right = await login();
  const me = await data(
    await app.request("/api/v1/auth/me", { headers: headers(left) }),
    AuthMeResponseSchema
  );
  const ctx = { tenantId: me.tenant.id, userId: me.user.id };
  const tx = createPgTransactions({ client: container.dbClient, buildTenantDb, buildSystemDb });
  const post = (session: Session, path: string, key: string, input: unknown) =>
    app.request(path, { method: "POST", headers: headers(session, key), body: JSON.stringify(input) });
  const project = await data(
    await post(left, "/api/v1/projects", "project.create:" + uuid(), {
      title: "委托交回 " + uuid(),
      template_id: "xuanhuan",
      guidance_level: "balanced",
      auto_advance: false
    }),
    ProjectResourceSchema,
    201
  );
  cleanup(project.id);
  const p = "/api/v1/projects/" + project.id;
  const chapter = await data(
    await post(left, p + "/chapters", "chapter.create:" + uuid(), { title: "河岸", chapter_number: 1 }),
    ChapterResourceSchema,
    201
  );
  const c = "/api/v1/chapters/" + chapter.id;
  const marker = uuid();
  const path = p + "/director/messages",
    key = "director.message.create:" + uuid();
  const edit = async (revision: number, text: string) => {
    const r = await app.request(c + "/draft", {
      method: "PATCH",
      headers: headers(right),
      body: JSON.stringify({
        chapter_revision: chapter.revision,
        draft_revision: revision,
        base_git_ref: null,
        draft_session_id: uuid(),
        client_updated_at: new Date().toISOString(),
        draft_content_temp: text
      })
    });
    expect(r.status).toBe(200);
  };
  await edit(chapter.draft_revision, "门🔑后，守门人决定留下。");
  const payload = {
    client_message_id: uuid(),
    content: "给我另一个结尾 " + marker,
    response_mode: "sync",
    workspace: {
      kind: "chapter",
      action: "continue",
      chapter_id: chapter.id,
      chapter_revision: chapter.revision,
      draft_revision: chapter.draft_revision + 1,
      base_git_ref: null,
      scope: "chapter"
    }
  };
  const send = (s: Session, op = key) => post(s, path, op, payload);
  const read = (s: Session, id: string) =>
    app.request(p + "/director/writings/" + id, { headers: headers(s) });
  const query = async (s: Session, id: string) => data(await read(s, id), WritingResourceSchema);
  const history = async (s: Session) =>
    data(
      await app.request(path + "?include_workspace=true", { headers: headers(s) }),
      z.array(DirectorMessageResourceSchema)
    );
  const relogin = async () => {
    for (const session of [left, right])
      expect(
        (await app.request("/api/auth/logout", { method: "POST", headers: headers(session) })).status
      ).toBe(200);
    return login();
  };
  const sql = container.dbClient.system;
  const evidence = () =>
    container.dbClient.app.begin(async (conn) => {
      await conn`select set_config('app.tenant_id',${ctx.tenantId},true),set_config('app.user_id',${ctx.userId},true)`;
      return conn<
        {
          id: string;
          writer_task_id: string;
          status: string;
          generation: number;
          attempts: number;
          observed: boolean;
          settled: number;
        }[]
      >`
     select w.id,w.writer_task_id,w.status,w.generation,count(a.call_id)::int attempts,bool_or(a.response_seen) observed,count(a.usage_id)::int settled from director_writings w
     left join writing_attempts a on a.writer_task_id=w.writer_task_id where w.project_id=${project.id} group by w.id`;
    });
  const counts = async () =>
    tx.withTenantTransaction(ctx, async (db) => {
      const ch = await db.chapters.findChapterById(chapter.id);
      return {
        status: ch?.status,
        git: ch?.gitRef,
        content: ch?.draftContentTemp,
        revision: ch?.draftRevision,
        versions: (await db.chapterVersions.listVersions(chapter.id, { limit: 2 })).items.length
      };
    });
  const ledger = () =>
    sql<
      { task_kind: string; task_id: string; call_id: string; status: string; cost: number }[]
    >`select task_kind,task_id,call_id,status,cost_microunits::int cost from llm_usage_events where project_id=${project.id} order by occurred_at,id`;
  const audit = async () => {
    expect(await sql`select id from review_reports where chapter_id=${chapter.id}`).toHaveLength(0);
    // 账号可有别的项目，先按相同作用域和月份分别汇总，再核对当前两级累计。
    const totals = await sql<{ scope: string; balanced: boolean }[]>`
     select b.scope,b.period_month,b.input_tokens_consumed=billed.input and b.output_tokens_consumed=billed.output and b.cost_consumed_microunits=billed.cost as balanced
     from quota_monthly_buckets b
     cross join lateral (select sum(input_tokens) input,sum(output_tokens) output,sum(cost_microunits) cost from llm_usage_events u
       where u.user_id=b.user_id and u.tenant_id=b.tenant_id and u.period_month=b.period_month and (b.project_id is null or u.project_id=b.project_id)) billed
     where b.tenant_id=${ctx.tenantId} and b.user_id=${ctx.userId} and (b.project_id is null or b.project_id=${project.id})`;
    expect(new Set(totals.map((row) => row.scope))).toEqual(new Set(["project", "user"]));
    expect(totals.every((row) => row.balanced)).toBe(true);
  };
  return {
    tenantId: ctx.tenantId,
    marker,
    chapter,
    path,
    left,
    right,
    payload,
    post,
    send,
    read,
    query,
    history,
    edit,
    relogin,
    evidence,
    ledger,
    audit,
    counts,
    sql
  };
}
type Book = Awaited<ReturnType<typeof book>>;

function observe(b: Book, mode: Journey) {
  const seen = createBarrier(),
    writing = createBarrier(),
    planning = createBarrier();
  const calls: LlmProviderRequest[] = [];
  // 取原始流方法并在真实实例上调用，保留组合根的模型响应和流式行为。
  const original = Reflect.get(MockLlmProvider.prototype, "callStream");
  let answer: string | undefined;
  const spy = vi.spyOn(MockLlmProvider.prototype, "callStream").mockImplementation(async function (
    this: MockLlmProvider,
    r,
    observer,
    options
  ) {
    if (!r.messages.some((m) => m.content.includes(b.marker)))
      return original.call(this, r, observer, options);
    calls.push(r);
    if (r.taskKind === "director_planning") await planning.wait();
    if (r.taskKind === "writer_proposal") await writing.wait();
    if (
      (r.taskKind === "director_planning" && mode === "规划失联") ||
      (r.taskKind === "writer_proposal" && mode === "首字前失联")
    )
      throw new LlmProviderError("模拟断线", { code: "llm.network_error", retryable: true });
    const actual = await original.call(this, r, observer, options);
    if (r.taskKind === "writer_proposal") {
      answer = actual.content;
      if (mode === "交回前失权") await seen.wait();
    }
    if (r.taskKind === "writer_proposal" && mode === "输出截断")
      return { ...actual, finishReason: "length" as const };
    return actual;
  });
  return {
    calls,
    answer: () => answer,
    writing,
    seen,
    planning,
    close: () => {
      seen.release();
      planning.release();
      writing.release();
      spy.mockRestore();
    }
  };
}

export async function verifyJourney(runtime: TestApp, mode: Journey): Promise<void> {
  const b = await book(runtime);
  const t = observe(b, mode);
  const changed = "门🔑后，守门人决定离开。";
  const edit = () => b.edit(b.payload.workspace.draft_revision, changed);
  const timeout = { timeout: 7000, interval: 60 };
  const calls = () => t.calls.map((call) => call.taskKind);
  try {
    const pending = Promise.resolve(b.send(b.left));
    try {
      await Promise.race([t.planning.entered, pending]);
      expect(calls()).toEqual(["director_planning"]);
      expect((await b.send(b.right)).status).toBe(409);
      expect((await b.send(b.right, "director.message.create:" + uuid())).status).toBe(409);
      expect(await b.evidence()).toHaveLength(0);
      if (mode === "未派发") await edit();
    } finally {
      t.planning.release();
    }
    const primary = await pending;
    if (mode === "规划失联" || mode === "未派发") {
      const expected = mode === "规划失联" ? 503 : 409;
      expect(primary.status).toBe(expected);
      expect((await b.send(await b.relogin())).status).toBe(expected);
      expect(calls()).toEqual(["director_planning"]);
      expect(await b.evidence()).toHaveLength(0);
      expect(await b.ledger()).toHaveLength(mode === "规划失联" ? 0 : 1);
      return;
    }
    const turn = await data(primary, DirectorMessageCreateResponseSchema);
    const id = turn.assistant_message.proposal?.writing_id;
    if (!id) throw new Error("原主回复未绑定唯一委托");
    await expect.poll(calls, timeout).toEqual(["director_planning", "writer_proposal"]);
    expect(await b.query(b.right, id)).toMatchObject({ status: "running", usage_mode: "none" });
    expect(await b.evidence()).toMatchObject([
      { id, attempts: 1, generation: 1, observed: false, settled: 0 }
    ]);
    const replay = async (s: Session) => {
      expect(await data(await b.send(s), DirectorMessageCreateResponseSchema)).toEqual(turn);
    };
    await replay(b.right);
    // 后台候选仍在执行时，再聊一轮。新对话不能把结果接到新的回复上。
    const more = await data(
      await b.post(b.right, b.path, "director.message.create:" + uuid(), {
        ...b.payload,
        client_message_id: uuid(),
        content: "那扇门开在哪里？",
        workspace: { ...b.payload.workspace, action: "discuss" }
      }),
      DirectorMessageCreateResponseSchema
    );
    expect(more.assistant_message.proposal).toBeUndefined();
    if (mode === "先改稿") await edit();
    t.writing.release();
    const lost = mode === "交回前失权";
    if (lost) {
      // 已经收到正文，但原调用尚未提交终态。在本次独立样书上只让它自己的真实租约过期。
      await expect.poll(t.answer, timeout).toContain("钟声");
      const writer = t.calls[1];
      if (!writer) throw new Error("没有写作尝试");
      const key = chapterStreamLeaseKey(b.tenantId, writer.taskId, "writer-proposal");
      const vk = runtime.container.valkeyClient;
      expect(await vk.eval('return redis.call("PEXPIRE",KEYS[1],ARGV[1])', [key], ["1"])).toBe(1);
      await expect.poll(() => vk.eval('return redis.call("EXISTS",KEYS[1])', [key], []), timeout).toBe(0);
      expect(await b.query(b.left, id)).toMatchObject({ usage_mode: "none", status: "running" });
      t.seen.release();
    }
    const expected =
      mode === "首字前失联" || lost
        ? "outcome_unknown"
        : mode === "输出截断"
          ? "failed"
          : mode === "先改稿"
            ? "superseded"
            : "ready";
    await expect
      .poll(
        async () => (await b.query(b.left, id)).status,
        lost ? { timeout: 76000, interval: 1000 } : timeout
      )
      .toBe(expected);
    const result = await b.query(b.left, id);
    if (expected === "ready" || expected === "superseded") expect(t.answer()).toContain("钟声");
    if (expected === "ready") expect(result).toMatchObject({ usage_mode: "apply", text: t.answer() });
    if (mode === "输出截断") expect(result).toMatchObject({ error_code: "llm.output_truncated" });
    if (mode === "先交回") await edit();
    const original = await b.evidence();
    expect(original).toMatchObject([
      {
        id,
        status: expected,
        generation: 1,
        attempts: 1,
        observed: mode !== "首字前失联",
        settled: expected === "outcome_unknown" ? 0 : 1,
        writer_task_id: t.calls[1]?.taskId
      }
    ]);
    const ledger = await b.ledger();
    const writer = ledger.filter((row) => row.task_kind === "writer_proposal");
    if (mode === "首字前失联" || lost) expect(writer).toHaveLength(0);
    else
      expect(writer).toMatchObject([{ task_id: t.calls[1]?.taskId, call_id: t.calls[1]?.callId, cost: 0 }]);
    expect(ledger.filter((row) => row.task_kind === "director_planning")).toHaveLength(2);
    await b.audit();
    const fresh = await b.relogin();
    expect((await b.read(b.left, id)).status).toBe(401);
    const history = await b.history(fresh);
    expect(history).toEqual([
      more.assistant_message,
      more.user_message,
      turn.assistant_message,
      turn.user_message
    ]);
    expect(JSON.stringify(history)).not.toContain("夜色沉入");
    await replay(fresh);
    const seen = await b.query(fresh, id);
    if (mode === "先交回" || mode === "先改稿")
      expect(seen).toMatchObject({
        status: "superseded",
        usage_mode: "compare",
        text: t.answer(),
        basis: { workspace: b.payload.workspace }
      });
    else if (mode === "委托失效") {
      expect(seen).toMatchObject({ status: "ready", usage_mode: "apply" });
    } else {
      expect(seen).toMatchObject({ status: expected, usage_mode: "none" });
      expect(JSON.stringify(seen)).not.toMatch(/"text"|夜色沉入|chapter_plan/u);
    }
    const edited = mode === "先交回" || mode === "先改稿";
    expect(await b.counts()).toEqual({
      status: "BACKLOG",
      git: null,
      content: edited ? changed : "门🔑后，守门人决定留下。",
      revision: edited ? 3 : 2,
      versions: 0
    });
    expect(await b.evidence()).toEqual(original);
    if (mode === "委托失效") {
      await b.sql`update chapters set deleted_at=now() where id=${b.chapter.id}`;
      expect((await b.read(fresh, id)).status).toBe(404);
      expect((await b.send(fresh)).status).toBe(404);
      expect(JSON.stringify(await b.history(fresh))).not.toContain(id);
    }
    expect(calls()).toEqual(["director_planning", "writer_proposal"]);
    expect(await b.ledger()).toEqual(ledger);
  } finally {
    t.close();
  }
}
