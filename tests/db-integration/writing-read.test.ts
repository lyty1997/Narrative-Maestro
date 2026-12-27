/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：通过实际登录和只读 HTTP 核对写作任务的归属、完整性和当前用途。
 */

import { idOf } from "./material-book.ts";
import { registerBookVersion, writingBook } from "./writing-fixture.ts";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { executeWriting } from "@narrative-maestro/core";
import { createUuidV7 as uuid } from "@narrative-maestro/shared";
import { LlmProviderError } from "@narrative-maestro/llm";
import { candidate, proposalFixture, queuedBook } from "./writer-proposal-fixture.ts";
import { createBarrier } from "./director-fakes.ts";

let f: Awaited<ReturnType<typeof proposalFixture>>;
type Book = Awaited<ReturnType<typeof queuedBook>>;
const url = (b: Book) => b.w.p + "/director/writings/" + b.id;
const read = (b: Book) => f.request(b.w, url(b));
const fresh = async (b: Book) => {
  const other = await f.relogin(b.w);
  expect(await read(b)).toMatchObject({ status: 401, cache: "no-store" });
  return f.request(other, url(b));
};
beforeEach(async () => {
  f = await proposalFixture();
});
afterEach(async () => {
  await f.close();
});

// 原章在下卷开头。上卷刻意使用与内部章号相反的阅读顺序，避免按章号凑出正确结果。
async function earlierChapters(b: Awaited<ReturnType<typeof writingBook>>, count: number) {
  const { tenantId, userId, project, volume } = b.w;
  const next = uuid();
  await f.sql`INSERT INTO volumes(id,tenant_id,project_id,volume_number,title,chapter_range)
    VALUES(${next},${tenantId},${project},2,'后卷','[1,100001)')`;
  await f.sql`UPDATE chapters SET volume_id=${next} WHERE id=${b.chapter}`;
  const ids: string[] = [];
  for (let i = 1; i <= count; i++) {
    const id = uuid();
    ids.push(id);
    await f.sql`INSERT INTO chapters(id,tenant_id,project_id,volume_id,title,chapter_number,catalog_position)
      VALUES(${id},${tenantId},${project},${volume},'上卷',${count + 2 - i},${i})`;
  }
  async function approve(position: number) {
    const id = ids[position - 1];
    if (!id) throw new Error("缺少前章");
    const ref = position.toString(16).padStart(40, "0");
    const version = uuid(),
      decision = uuid();
    const [chapter] = await f.sql<{ file_path: string }[]>`UPDATE chapters SET revision=2,git_ref=${ref}
      WHERE id=${id} RETURNING file_path`;
    if (!chapter) throw new Error("缺少前章文件");
    await f.sql`INSERT INTO chapter_versions(id,tenant_id,project_id,chapter_id,git_ref,source,created_by_user_id)
      VALUES(${version},${tenantId},${project},${id},${ref},'author',${userId})`;
    f.files.set(project + ":" + chapter.file_path + ":" + ref, "前情线索" + String(position));
    const choose = (key: string, invalidates: string | null) =>
      f.sql`INSERT INTO chapter_decisions(id,tenant_id,project_id,chapter_id,user_id,version_id,git_ref,mode,invalidates_id)
        VALUES(${key},${tenantId},${project},${id},${userId},${version},${ref},${invalidates ? "invalidated" : "direct"},${invalidates})`;
    await choose(decision, null);
    return { id, decision, version, ref, choose };
  }
  return approve;
}

it.each([false, true])(
  "前面三章均是占位，仍按目录判断开篇并回读更早的定稿，有已批稿 %s",
  async (approved) => {
    const b = await writingBook(f);
    const approve = await earlierChapters(b, 4);
    const first = approved ? await approve(1) : null;
    const discuss = await b.send(b.input("auto", "帮我写第一章"));
    expect(discuss.status).toBe(200);
    expect(await b.tasks()).toHaveLength(0);
    expect((await b.send(b.input("continue", "按全书前情接着写"))).status).toBe(200);
    expect((await b.tasks())[0]?.basis).toMatchObject({
      previous: first ? [{ id: first.id, decisionId: first.decision }] : []
    });
    expect(f.inputs.at(-1)?.includes("前情线索1")).toBe(approved);
  }
);

it("候选读取当前正式稿时停机，不再请求三份前情或调用模型", async () => {
  const b = await queuedBook(f, async (book) => {
    const approve = await earlierChapters(book, 3);
    for (const position of [1, 2, 3]) await approve(position);
    const v = await registerBookVersion(f, book, "门开了。");
    return book.input("continue", "接着写", 1, { chapter_revision: v.revision, base_git_ref: v.ref });
  });
  const runtime = f.runtime(),
    stop = new AbortController();
  const service = runtime.sources.chapterService;
  const readVersion = service.getVersion.bind(service);
  let signal: AbortSignal | undefined;
  const reads = vi.spyOn(service, "getVersion").mockImplementation(async (ctx, id, ref, options) => {
    const file = await readVersion(ctx, id, ref);
    if (id === b.chapter) {
      signal = options?.executionSignal;
      stop.abort();
    }
    return file;
  });
  await executeWriting(runtime, b.job, stop.signal);
  expect(reads).toHaveBeenCalledTimes(1);
  expect(signal?.aborted).toBe(true);
  expect(f.calls).toHaveLength(0);
  expect(await b.attempts()).toHaveLength(0);
});

it("一份前情失败后取消其余读取，等待延迟读取退出后才释放候选租约", async () => {
  const b = await queuedBook(f, async (book) => {
    const approve = await earlierChapters(book, 2);
    await approve(1);
    await approve(2);
    return book.input("continue", "接着写");
  });
  const runtime = f.runtime(),
    delayed = createBarrier();
  const release = vi.spyOn(runtime.leases, "release");
  const failed = new Error("前情不可读");
  let cancelled = false;
  const service = runtime.sources.chapterService;
  const readVersion = service.getVersion.bind(service);
  vi.spyOn(service, "getVersion").mockImplementation(async (ctx, id, ref, options) => {
    if (ref.endsWith("1")) {
      await delayed.entered;
      throw failed;
    }
    options?.executionSignal?.addEventListener(
      "abort",
      () => {
        cancelled = true;
      },
      { once: true }
    );
    await delayed.wait();
    return readVersion(ctx, id, ref);
  });
  const result = executeWriting(runtime, b.job).catch((error: unknown) => error);
  try {
    await vi.waitUntil(() => cancelled || release.mock.calls.length > 0);
    expect(release).not.toHaveBeenCalled();
    expect(cancelled).toBe(true);
  } finally {
    delayed.release();
    await result;
  }
  expect(await result).toBe(failed);
  expect(release).toHaveBeenCalledTimes(1);
  expect(f.calls).toHaveLength(0);
});

it.each(["book", "chapter", "selection"] as const)(
  "%s 范围从主会话到 Writer 一致，倒序批准、逆序取回不改变前情顺序",
  async (scope) => {
    const b = await queuedBook(f, async (book) => {
      const approve = await earlierChapters(book, 2);
      await approve(2);
      await approve(1);
      expect((await book.edit("甲乙丙")).status).toBe(200);
      return book.input("continue", "接着写", 2, {
        scope,
        ...(scope === "selection" && { selection: { start: 1, end: 2 } })
      });
    });
    const runtime = f.runtime();
    const service = runtime.sources.chapterService;
    const get = service.getVersion.bind(service);
    const first = createBarrier();
    const finished: string[] = [];
    vi.spyOn(service, "getVersion").mockImplementation(async (ctx, id, ref, options) => {
      const value = await get(ctx, id, ref, options);
      if (ref.endsWith("1")) await first.wait();
      finished.push(ref.slice(-1));
      if (ref.endsWith("2")) first.release();
      return value;
    });
    const task = executeWriting(runtime, b.job);
    try {
      if (scope === "book") await vi.waitUntil(() => finished.includes("2"), { timeout: 5000 });
    } finally {
      first.release();
      await task;
    }
    expect(finished).toEqual(scope === "book" ? ["2", "1"] : []);
    expect(f.calls).toHaveLength(1);
    for (const text of [f.inputs[0], JSON.stringify(f.calls[0]?.messages)]) {
      expect(text?.match(/前情线索\d+/gu) ?? []).toEqual(scope === "book" ? ["前情线索1", "前情线索2"] : []);
      expect(text).toContain("乙");
      expect(text?.includes("甲乙丙")).toBe(scope !== "selection");
    }
  }
);

it("前情只取最近三份当前有效定稿，按阅读顺序给 Director 和 Writer，失效后不能再用", async () => {
  const expected: { chapter_id: string; decision_id: string; version_id: string; git_ref: string }[] = [];
  const b = await queuedBook(f, async (book) => {
    const approve = await earlierChapters(book, 10);
    await approve(1);
    for (const position of [2, 4, 6]) {
      const { id, decision, version, ref, choose } = await approve(position);
      expected.push({ chapter_id: id, decision_id: decision, version_id: version, git_ref: ref });
      if (position === 4) {
        const later = uuid();
        await choose(later, null);
        await choose(uuid(), later);
      }
    }
    const invalid = await approve(7);
    await invalid.choose(uuid(), invalid.decision);
    const changed = await approve(8);
    await f.sql`UPDATE chapters SET git_ref=${"e".repeat(40)},revision=3 WHERE id=${changed.id}`;
    const aside = await approve(9);
    await f.sql`UPDATE chapters SET in_story=false WHERE id=${aside.id}`;
    return book.input("continue", "接着写");
  });
  await f.run(b.job);
  expect(await read(b)).toMatchObject({
    status: 200,
    body: { data: { usage_mode: "apply", basis: { previous: expected } } }
  });
  for (const input of [f.inputs[0], JSON.stringify(f.calls[0]?.messages)]) {
    expect(input?.match(/前情线索\d+/gu)).toEqual(["前情线索2", "前情线索4", "前情线索6"]);
  }
  const last = expected.at(-1);
  if (!last) throw new Error("缺少定稿依据");
  await f.sql`INSERT INTO chapter_decisions(id,tenant_id,project_id,chapter_id,user_id,version_id,git_ref,mode,invalidates_id)
      VALUES(${uuid()},${b.w.tenantId},${b.w.project},${last.chapter_id},${b.w.userId},${last.version_id},${last.git_ref},'invalidated',${last.decision_id})`;
  expect(await read(b)).toMatchObject({ body: { data: { usage_mode: "none", status: "superseded" } } });
});

it("仅可应用的完整交回给出精确依据、原文和建议，原回复只含引用。重登查回不再次执行", async () => {
  const b = await queuedBook(f);
  const initial = await read(b);
  expect(initial).toMatchObject({
    status: 200,
    cache: "no-store",
    body: { data: { status: "queued", usage_mode: "none" } }
  });
  expect(JSON.stringify(initial.body)).not.toContain("天明");
  expect(f.calls).toHaveLength(0);
  await f.run(b.job);
  const before = await b.events();
  const result = await read(b);
  expect(result).toMatchObject({
    status: 200,
    cache: "no-store",
    body: {
      data: {
        writing_id: b.id,
        chapter_id: b.chapter,
        action: "draft",
        status: "ready",
        usage_mode: "apply",
        text: candidate,
        outline: "三声钟响",
        chapter_plan: "让守门人守到天明。",
        basis: {
          workspace: {
            chapter_id: b.chapter,
            chapter_revision: 1,
            draft_revision: 1,
            base_git_ref: null,
            scope: "book"
          },
          stage: "INSPIRATION",
          story_order_revision: 2,
          current_version_id: null,
          has_draft: false,
          plan: null,
          outlines: [],
          previous: [],
          report_id: null
        }
      }
    }
  });
  for (const secret of [
    b.job.writerTaskId,
    b.w.userId,
    b.w.tenantId,
    "call_id",
    "usage_id",
    "generation",
    "question",
    "lease_expires_at"
  ])
    expect(JSON.stringify(result.body)).not.toContain(secret);
  const messages = await f.request(b.w, b.path + "?include_workspace=true");
  expect(JSON.stringify(messages.body)).toContain(b.id);
  expect(JSON.stringify(messages.body)).not.toContain(candidate);
  expect(await fresh(b)).toMatchObject({
    status: 200,
    cache: "no-store",
    body: { data: { text: candidate, usage_mode: "apply" } }
  });
  expect(await b.events()).toEqual(before);
  expect(await b.usage()).toHaveLength(1);
  expect(f.calls).toHaveLength(1);
});

it.each(["先改稿", "先交回"])("%s 后重登仅能与原选段对照，改短后不按新文解释旧区间", async (order) => {
  const b = await queuedBook(f, async (book) => {
    expect((await book.edit("门🔑后")).status).toBe(200);
    return book.input("rewrite", "改写选段", 2, { scope: "selection", selection: { start: 1, end: 2 } });
  });
  const change = async () => {
    expect((await b.edit("锁", 2)).status).toBe(200);
  };
  await f.run(b.job, { content: "🗝️", ...(order === "先改稿" ? { afterMeter: change } : {}) });
  if (order === "先交回") {
    expect(await read(b)).toMatchObject({ body: { data: { status: "ready", usage_mode: "apply" } } });
    await change();
  }
  expect(await b.state()).toMatchObject({ status: order === "先改稿" ? "superseded" : "ready" });
  const result = await fresh(b);
  expect(result).toMatchObject({
    status: 200,
    cache: "no-store",
    body: {
      data: {
        usage_mode: "compare",
        status: "superseded",
        text: "🗝️",
        basis: {
          workspace: { draft_revision: 2, scope: "selection", selection: { start: 1, end: 2 } },
          has_draft: true,
          story_order_revision: null
        }
      }
    }
  });
  expect(JSON.stringify(result.body)).not.toContain("门🔑后");
  expect(
    await f.sql`select draft_content_temp,draft_revision from chapters where id=${b.chapter}`
  ).toMatchObject([{ draft_content_temp: "锁", draft_revision: 3 }]);
  expect(f.calls).toHaveLength(1);
});
it("空凭据、跨作者、跨作品、错误身份和撤回后都不能靠原引用找回正文", async () => {
  const b = await queuedBook(f),
    other = await f.author();
  await f.run(b.job);
  const denied = { status: 404, cache: "no-store", body: { error_code: "director.writing_not_found" } };
  expect(await f.request({ ...b.w, cookie: "" }, url(b))).toMatchObject({ status: 401, cache: "no-store" });
  expect(await f.request(other, url(b))).toMatchObject(denied);
  for (const path of [
    other.p + "/director/writings/" + b.id,
    url(b).replace(b.id, uuid()),
    url(b).replace(b.id, "x"),
    url(b).replace(b.w.project, "x")
  ])
    expect(await f.request(b.w, path)).toMatchObject(denied);
  await f.sql`update chapters set deleted_at=now() where id=${b.chapter}`;
  const response = await read(b);
  expect(response).toMatchObject(denied);
  expect(JSON.stringify(response.body)).not.toContain(candidate);
  expect(await b.state()).toBeNull();
});

it("已记账但未交回、待核期间查回均不重发也无正文与计划", async () => {
  const b = await queuedBook(f);
  const barrier = createBarrier();
  const active = f.run(b.job, { afterMeter: () => barrier.wait() });
  try {
    await Promise.race([barrier.entered, active]);
    expect(await b.usage()).toHaveLength(1);
    expect(await read(b)).toMatchObject({ body: { data: { status: "running", usage_mode: "none" } } });
  } finally {
    barrier.release();
    await active;
  }
  const c = await queuedBook(f);
  await f.run(c.job, {
    provider: () =>
      Promise.reject(new LlmProviderError("首字前断开", { code: "llm.network_error", retryable: true }))
  });
  for (const r of [await read(c), await fresh(c)]) {
    expect(r).toMatchObject({
      status: 200,
      body: { data: { status: "outcome_unknown", usage_mode: "none" } }
    });
    expect(JSON.stringify(r.body)).not.toMatch(/"text"|三声钟响|天明/u);
  }
  expect(f.calls).toHaveLength(2);
  expect(await c.attempts()).toHaveLength(1);
});
it("执行前改稿、只交回片段、被拦截和输出越界都没有候选", async () => {
  const unsent = await queuedBook(f);
  await f.run(unsent.job, {
    beforeProvider: async () => {
      expect((await unsent.edit("已手写")).status).toBe(200);
    }
  });
  expect(await read(unsent)).toMatchObject({ body: { data: { status: "superseded", usage_mode: "none" } } });
  expect(await unsent.attempts()).toHaveLength(0);
  for (const options of [
    { provider: () => Promise.resolve({ finishReason: "length" as const }) },
    { content: "示例拦截词" },
    { content: "多".repeat(500001) }
  ]) {
    const b = await queuedBook(f);
    await f.run(b.job, options);
    const r = await read(b);
    expect(r).toMatchObject({ status: 200, body: { data: { usage_mode: "none" } } });
    expect(JSON.stringify(r.body)).not.toMatch(/"text"|三声钟响|天明|示例拦截词/u);
  }
  expect(f.calls).toHaveLength(3);
});
it("仅作者改稿允许对照，再改变写作依据即隐藏正文，原交回不改写", async () => {
  const b = await queuedBook(f);
  await f.run(b.job);
  expect((await b.edit("我的结尾")).status).toBe(200);
  expect(await read(b)).toMatchObject({ body: { data: { usage_mode: "compare" } } });
  await f.sql`update projects set status='OUTLINE' where id=${b.w.project}`;
  const r = await read(b);
  expect(r).toMatchObject({ status: 200, body: { data: { usage_mode: "none", status: "superseded" } } });
  expect(JSON.stringify(r.body)).not.toMatch(/"text"|三声钟响|天明/u);
  expect(await b.state()).toMatchObject({ status: "ready", resultText: candidate });
});

it("模拟已计量但漏写任务完成事件的异常交回，不能把结果状态或费用当成完整凭据", async () => {
  const b = await queuedBook(f);
  await f.run(b.job, {
    afterMeter: async () => {
      const state = await b.state();
      if (!state?.live) throw new Error("测试需要原执行人");
      expect(
        await f.tx(b.job, (tx) =>
          tx.writingAttempts.finish(state, { status: "ready", failureCode: null, text: "未经完整交回" })
        )
      ).toBe(true);
    }
  });
  expect(await b.usage()).toHaveLength(1);
  expect(await b.state()).toMatchObject({ status: "ready", resultText: "未经完整交回" });
  expect((await b.events()).map((e) => e.kind)).toEqual(["agent.task_started"]);
  const r = await fresh(b);
  expect(r).toMatchObject({
    status: 200,
    body: { data: { status: "failed", error_code: "llm.provider_protocol_error", usage_mode: "none" } }
  });
  expect(JSON.stringify(r.body)).not.toMatch(/"text"|未经完整交回|三声钟响/u);
});

it("来自问题的 UUID 大写拼法与数据库回读的原章身份一致", async () => {
  const b = await queuedBook(f, (book) =>
    Promise.resolve(book.input("draft", "起草本章", 1, { chapter_id: book.chapter.toUpperCase() }))
  );
  await f.run(b.job);
  expect(await b.state()).toMatchObject({ status: "ready", resultText: candidate });
  const r = await f.request(b.w, url(b).replace(b.id, b.id.toUpperCase()));
  expect(r).toMatchObject({
    status: 200,
    body: { data: { writing_id: b.id, chapter_id: b.chapter, usage_mode: "apply", text: candidate } }
  });
});
it.each(["selection", "chapter", "book"])(
  "依据只含 %s 实际用到的材料。改安排后选段仍可用，其他范围不可读",
  async (scope) => {
    let rule = "",
      link = "",
      outline = "";
    const b = await queuedBook(f, async (book) => {
      const { w, chapter } = book;
      expect((await book.edit("门🔑后")).status).toBe(200);
      outline = idOf(
        (
          await f.request(
            w,
            w.p + "/outlines",
            { node_type: "chapter", title: "章名", body: "只在大纲的树", metadata: {} },
            "outline.create:" + uuid()
          )
        ).body
      );
      rule = idOf(
        (
          await f.request(
            w,
            w.p + "/rules",
            { volume_id: w.volume, chapter_number: 1, detailed_outline: "只在安排的钟楼" },
            "rule.create:" + uuid()
          )
        ).body
      );
      link = idOf(
        (
          await f.request(
            w,
            w.p + "/materials/chapter_plan/" + rule + "/confirmations",
            { revision: 1, chapter_id: chapter, chapter_revision: 1 },
            "material.confirm:" + uuid()
          )
        ).body
      );
      return book.input("rewrite", "重写", 2, {
        scope,
        ...(scope === "selection" ? { selection: { start: 1, end: 2 } } : {})
      });
    });
    await f.run(b.job);
    const before = await read(b);
    expect(before).toMatchObject({
      status: 200,
      body: {
        data: {
          usage_mode: "apply",
          basis: {
            outlines: scope === "book" ? [{ id: outline, revision: 1 }] : [],
            plan: scope === "selection" ? null : { rule_id: rule, link_id: link, revision: 1 }
          }
        }
      }
    });
    const seen = JSON.stringify(f.calls[0]?.messages);
    expect(seen.includes("只在大纲的树")).toBe(scope === "book");
    expect(seen.includes("只在安排的钟楼")).toBe(scope !== "selection");
    expect(JSON.stringify(before.body)).not.toMatch(/只在大纲的树|只在安排的钟楼/u);
    expect(
      (
        await f.request(
          b.w,
          "/api/v1/rules/" + rule,
          { revision: 1, detailed_outline: "门前只剩月色" },
          undefined,
          "PATCH"
        )
      ).status
    ).toBe(200);
    expect(await fresh(b)).toMatchObject({
      status: 200,
      body: { data: { usage_mode: scope === "selection" ? "apply" : "none" } }
    });
  }
);

it("已有正式稿时也使用同一章的版本，后续换版不能读回正文", async () => {
  const b = await writingBook(f);
  const version = await registerBookVersion(f, b, "钉在门上的纸条");
  const request = b.input("continue", "接着写", 1, {
    chapter_id: b.chapter.toUpperCase(),
    chapter_revision: version.revision,
    base_git_ref: version.ref
  });
  expect((await b.send(request)).status).toBe(200);
  const [task] = await b.tasks();
  if (!task) throw new Error("缺少委托");
  await f.run({ tenantId: b.w.tenantId, userId: b.w.userId, writerTaskId: task.writer_task_id });
  expect(JSON.stringify(f.calls[0]?.messages)).toContain("钉在门上的纸条");
  const path = b.w.p + "/director/writings/" + task.id;
  expect(await f.request(b.w, path)).toMatchObject({
    status: 200,
    body: { data: { usage_mode: "apply", basis: { current_version_id: version.id } } }
  });
  await registerBookVersion(f, b, "已经被雨水冲走", "d".repeat(40));
  const after = await f.request(b.w, path);
  expect(after).toMatchObject({ status: 200, body: { data: { usage_mode: "none" } } });
  expect(JSON.stringify(after.body)).not.toContain(candidate);
});

it("新版本已送审，读取旧候选不索取审核写锁，只报告失效", async () => {
  const b = await queuedBook(f);
  await f.run(b.job);
  await f.sql`update chapters set status='REVIEWING',revision=2,git_ref='ab1c2345' where id=${b.chapter}`;
  const result = await read(b);
  expect(result).toMatchObject({ status: 200, body: { data: { status: "superseded", usage_mode: "none" } } });
  expect(JSON.stringify(result.body)).not.toContain(candidate);
});
