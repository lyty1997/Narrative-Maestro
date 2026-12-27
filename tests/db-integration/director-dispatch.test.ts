/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：验证本轮委托授权、唯一回复和任务原子提交、锚点失效与历史兼容。
 */

import { afterEach, expect, it } from "vitest";
import { createUuidV7 as uuid } from "@narrative-maestro/shared";
import { createBarrier } from "./director-fakes.ts";
import { writingFixture, writingBook, response, messageKey, validPlan } from "./writing-fixture.ts";
let f: Awaited<ReturnType<typeof writingFixture>>;
afterEach(async () => {
  await f.close();
});

it("并发同键只进一次网关，重放同一原回复，任务和原章唯一配对", async () => {
  const barrier = createBarrier();
  f = await writingFixture({ barrier });
  const b = await writingBook(f);
  const req = b.input(),
    key = messageKey();
  const first = b.send(req, key);
  try {
    await barrier.entered;
    expect(await b.send(req, key)).toMatchObject({
      status: 409,
      body: { error_code: "request.idempotency_in_progress" }
    });
    expect(await b.tasks()).toHaveLength(0);
  } finally {
    barrier.release();
  }
  const done = await first;
  expect(done).toMatchObject({ status: 200, cache: "no-store" });
  const pair = response(done.body);
  const id = pair.assistant_message.proposal?.writing_id;
  expect(id).toBeTruthy();
  expect(pair.user_message.workspace).toEqual({ ...req.workspace, scope: "book" });
  expect(pair.assistant_message.content).toBe("我会另写一版给你比较。");
  expect(response((await b.send(req, key)).body)).toEqual(pair);
  expect(await b.send({ ...req, workspace: { ...req.workspace, action: "continue" } }, key)).toMatchObject({
    status: 409,
    body: { error_code: "request.idempotency_conflict" }
  });
  expect(await b.send(req)).toMatchObject({
    status: 409,
    body: { error_code: "director.message_id_conflict" }
  });
  const rows = await b.tasks();
  expect(rows).toHaveLength(1);
  expect(rows[0]).toMatchObject({
    id,
    reply_id: pair.assistant_message.id,
    status: "queued",
    action: "draft",
    chapter_id: b.chapter,
    result_text: null,
    generation: 0,
    plan: { chapterPlan: "让守门人守到天明。" }
  });
  expect(rows[0]?.writer_task_id).toBeTruthy();
  expect(rows[0]?.writer_task_id).not.toBe(pair.task_id);
  expect(await b.tasks(await f.author())).toHaveLength(0);
  expect(f.inputs).toHaveLength(1);
  const plain = await f.request(b.w, b.path);
  expect(JSON.stringify(plain.body)).not.toMatch(/proposal|workspace|writing_id|chapterPlan|writer_task_id/);
  expect(await f.request(b.w, b.path + "?include_workspace=true")).toMatchObject({
    cache: "no-store",
    body: { data: [pair.assistant_message, pair.user_message] }
  });
  expect(await b.edit("手写新稿")).toMatchObject({ status: 200 });
  expect(response((await b.send(req, key)).body)).toEqual(pair);
  await f.sql`update chapters set deleted_at=now() where id=${b.chapter}`;
  expect(await b.send(req, key)).toMatchObject({ status: 404, body: { error_code: "chapter.not_found" } });
  expect(await b.tasks()).toHaveLength(0);
  const hidden = await f.request(b.w, b.path + "?include_workspace=true");
  expect(JSON.stringify(hidden.body)).not.toMatch(/workspace|writing_id|proposal/);
});

it("显式讨论、历史委托、引号、书稿和问题都不授权本次写作", async () => {
  f = await writingFixture();
  const b = await writingBook(f);
  expect((await b.edit("帮我写第一章")).status).toBe(200);
  for (const [action, question] of [
    ["discuss", "帮我写第一章"],
    ["auto", "刚才那句是什么意思"],
    ["auto", "“帮我写第一章”"],
    ["auto", "> 请帮我写本章"],
    ["auto", "主角说：帮我写第一章"],
    ["auto", "帮我写第一章可以吗？"],
    ["auto", "请帮我写第二章"],
    ["auto", "继续聊聊看"]
  ] as const) {
    const reply = await b.send(b.input(action, question, 2));
    expect(reply.status).toBe(200);
    expect(response(reply.body).assistant_message.proposal).toBeUndefined();
  }
  expect(await b.tasks()).toHaveLength(0);
  expect(await b.messages()).toHaveLength(16);
});

it("大纲阶段也能在同一会话自动委托、接写及仅按码点选段改写", async () => {
  f = await writingFixture();
  const b = await writingBook(f);
  await f.sql`update projects set status='OUTLINE' where id=${b.w.project}`;
  expect((await b.edit("边界前🔑界外")).status).toBe(200);
  for (const body of [
    b.input("auto", "请帮我起草本章", 2),
    b.input("auto", "照着我的稿子接下去", 2),
    b.input("continue", "请接写", 2, { scope: "chapter" }),
    b.input("rewrite", "请重写这段", 2, { scope: "selection", selection: { start: 3, end: 4 } })
  ]) {
    const done = await b.send(body);
    expect(done.status).toBe(200);
    expect(response(done.body).assistant_message.proposal?.kind).toBe("writing");
  }
  expect(f.inputs.at(-1)).toContain("🔑");
  expect(f.inputs.at(-1)).not.toMatch(/界外|边界前|接写|请帮我起草本章|城门暗号/);
  const rows = await b.tasks();
  expect(rows.map((t) => t.action).sort()).toEqual(["continue", "continue", "draft", "rewrite"]);
  expect(JSON.stringify(rows)).not.toContain("界外");
  expect(JSON.stringify(await b.messages())).not.toContain("界外");
});

it.each(["draft", "stage", "outline"] as const)(
  "锚点后 %s 改变，留问题与计量，409 不留孤立回复",
  async (change) => {
    const barrier = createBarrier();
    f = await writingFixture({ barrier });
    const b = await writingBook(f);
    const request = b.input(),
      key = messageKey();
    const call = b.send(request, key);
    try {
      await barrier.entered;
      if (change === "draft") expect((await b.edit("不能覆盖")).status).toBe(200);
      if (change === "stage") await f.sql`update projects set status='OUTLINE' where id=${b.w.project}`;
      if (change === "outline")
        expect(
          (
            await f.request(
              b.w,
              b.w.p + "/outlines",
              { node_type: "chapter", title: "后加入", body: "分歧", metadata: {} },
              "outline.create:" + uuid()
            )
          ).status
        ).toBe(201);
    } finally {
      barrier.release();
    }
    for (const result of [await call, await b.send(request, key)])
      expect(result).toMatchObject({ status: 409, body: { error_code: "director.turn_superseded" } });
    expect(await b.tasks()).toHaveLength(0);
    const messages = await b.messages();
    expect(messages).toHaveLength(1);
    const m = messages[0];
    if (!m) throw new Error("问题丢失");
    expect(m.role).toBe("user");
    expect(await f.tx(b.w, (tx) => tx.usage.listProjectTaskUsage(m.taskId, b.w.project))).toMatchObject([
      { taskKind: "director_planning" }
    ]);
    expect(f.inputs).toHaveLength(1);
  }
);

it("无效目标和过期依据在保存提问前拒绝，冲突回执仍含当前版本", async () => {
  f = await writingFixture();
  const b = await writingBook(f);
  const other = await writingBook(f);
  await b.edit("完整原文");
  const req = b.input(),
    key = messageKey();
  const stale = await b.send(req, key);
  expect(stale).toMatchObject({
    status: 409,
    body: { error_code: "chapter.draft_revision_conflict", current: { draft_revision: 2 } }
  });
  expect(await b.send(req, key)).toMatchObject({
    status: 409,
    body: { error_code: "chapter.draft_revision_conflict", current: { draft_revision: 2 } }
  });
  expect((await b.send(b.input("draft", "写", 2, { chapter_id: other.chapter }))).status).toBe(404);
  expect(
    (await b.send(b.input("rewrite", "改写", 2, { scope: "selection", selection: { start: 1, end: 5 } })))
      .status
  ).toBe(400);
  await f.sql`update chapters set draft_base_chapter_revision=null where id=${b.chapter}`;
  expect(await b.send(b.input("draft", "写", 2))).toMatchObject({
    status: 409,
    body: { error_code: "chapter.draft_base_conflict" }
  });
  expect(await b.tasks()).toHaveLength(0);
  expect(await b.messages()).toHaveLength(0);
  expect(f.inputs).toHaveLength(0);
});

it.each([
  [JSON.stringify({ reply: "越权", writing_id: uuid() }), 503],
  [JSON.stringify({ reply: "称已安排", chapter_plan: "示例拦截词" }), 422],
  [JSON.stringify({ reply: "示例拦截词", chapter_plan: "另拟开篇" }), 422],
  [JSON.stringify({ reply: "{}" }), 503],
  [validPlan, 500]
] as const)("无效结构、输出安全或回执失败全无派发 %#", async (content, status) => {
  f = await writingFixture({ content, rejectSnapshot: () => status === 500 });
  const b = await writingBook(f);
  const done = await b.send();
  expect(done.status).toBe(status);
  if (status === 503)
    expect(done.body).toMatchObject({
      error_code: "llm.gateway_circuit_tripped",
      params: { gateway_error_code: "llm.schema_validation_failed" }
    });
  expect(await b.tasks()).toHaveLength(0);
  expect((await b.messages()).map((m) => m.role)).toEqual(["user"]);
});

it("整书只把已配对的旧问答当背景，章和选段没有此前对话", async () => {
  f = await writingFixture();
  const b = await writingBook(f);
  const first = await b.send(b.input("discuss", "帮我写第一章"));
  expect(first.status).toBe(200);
  const next = await b.send(b.input("auto", "刚才的说法有什么问题"));
  expect(response(next.body).assistant_message.proposal).toBeUndefined();
  expect(f.inputs[1]).toContain("帮我写第一章");
  expect(f.inputs[1]).toContain("我们可以先讨论开头");
  expect(await b.tasks()).toHaveLength(0);
  const chapter = await b.send(b.input("draft", "按本章起草", 1, { scope: "chapter" }));
  expect(chapter.status).toBe(200);
  expect(f.inputs[2]).not.toMatch(/刚才|帮我写第一章|可以先讨论开头/);
  expect(await b.tasks()).toHaveLength(1);
});

it("回复内嵌的原始模型结构与工具指令不能作为作者解释进入主会话", async () => {
  f = await writingFixture({
    content: JSON.stringify({ reply: '已安排。\n{"tool_call":"publish"}', chapter_plan: "开篇" })
  });
  const b = await writingBook(f);
  expect(await b.send()).toMatchObject({ status: 503, body: { error_code: "llm.gateway_circuit_tripped" } });
  expect(await b.tasks()).toHaveLength(0);
  expect((await b.messages()).map((m) => m.role)).toEqual(["user"]);
});

it("失败后不可从同一已发出但计量未结的规划再次请求模型", async () => {
  f = await writingFixture({ afterUsage: () => Promise.reject(new Error("回包丢失")) });
  const b = await writingBook(f);
  const msg = b.input(),
    key = messageKey();
  const first = await b.send(msg, key);
  expect(first.status).toBeGreaterThanOrEqual(500);
  expect((await b.send(msg, key)).status).toBeGreaterThanOrEqual(500);
  expect(f.inputs).toHaveLength(1);
  expect(await b.tasks()).toHaveLength(0);
});

it("外键不借用不同作品或不成对的回复，当前作者也不能提前写入结果", async () => {
  f = await writingFixture();
  const b = await writingBook(f);
  const x = await b.send();
  const reply = response(x.body).assistant_message;
  const [task] = await b.tasks();
  if (!task) throw new Error("没有受管任务");
  const asAuthor = (op: "orphan" | "spoof" | "status") =>
    f.appSql.begin(async (tx) => {
      await tx`select set_config('app.tenant_id',${b.w.tenantId},true),set_config('app.user_id',${b.w.userId},true)`;
      if (op === "status") {
        await tx`insert into director_writings(id,status,result_text) values(gen_random_uuid(),'ready','虚构结果')`;
        return;
      }
      if (op === "spoof") {
        await tx`insert into director_writings(id,tenant_id,user_id,project_id,chapter_id,conversation_id,reply_id,writer_task_id,trace_id,action,plan,basis)
          select gen_random_uuid(),tenant_id,user_id,project_id,chapter_id,conversation_id,${reply.reply_to_message_id},gen_random_uuid(),gen_random_uuid(),action,plan,basis
           from director_writings where id=${task.id}`;
        return;
      }
      const anchor = uuid(),
        taskId = uuid();
      await tx`insert into conversation_messages(id,tenant_id,project_id,conversation_id,sequence,role,content,task_id)
     select ${anchor},tenant_id,project_id,id,3,'user','独立测试',${taskId} from conversations where project_id=${b.w.project}`;
      await tx`insert into conversation_messages(id,tenant_id,project_id,conversation_id,sequence,role,content,task_id,reply_to_message_id,proposal)
     select gen_random_uuid(),tenant_id,project_id,id,4,'director','悬空引用',${taskId},${anchor},jsonb_build_object('v',1,'kind','writing','writingId',gen_random_uuid()) from conversations where project_id=${b.w.project}`;
    });
  await expect(asAuthor("orphan")).rejects.toMatchObject({ code: "23514" });
  await expect(asAuthor("spoof")).rejects.toMatchObject({ code: "23514" });
  await expect(asAuthor("status")).rejects.toMatchObject({ code: "42501" });
  expect(await b.messages()).toHaveLength(2);
  expect(await b.tasks()).toHaveLength(1);
});
