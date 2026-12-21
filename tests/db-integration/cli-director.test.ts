/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：用真实前台进程、数据库和主会话验证外部提问、原轮提交与回执。
 */

import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { z } from "zod";
import {
  createUuidV7 as uuid,
  CliGrantSchema,
  CliReplyReceiptSchema,
  CliHistorySchema,
  SourcedDirectorHistorySchema
} from "@narrative-maestro/shared";
import { roles } from "./test-roles.ts";
import { withTerminal } from "../../scripts/e2e/cli-terminal.ts";
import { openCliFixture, pairing, type CliFixture, type CliAuthor } from "./cli-fixture.ts";

let drop: "chat" | "reply" | null = null;
let f: CliFixture;
beforeAll(async () => {
  f = await openCliFixture(undefined, (method, path, status) => {
    if (method !== "POST" || status !== 201 || !drop || !path.endsWith(drop === "chat" ? "/turns" : "/reply"))
      return false;
    drop = null;
    return true;
  });
});
afterAll(async () => {
  await f.close();
});

async function author() {
  const a = await f.author();
  await f.admin`INSERT INTO conversations(id,tenant_id,project_id) VALUES(${uuid()},${a.tenantId},${a.project})`;
  return a;
}
async function grant(a: CliAuthor, code: string, enable = true, expectedGrantId?: string) {
  const issued = await f.web(
    a,
    a.grants,
    {
      pair_code: code,
      ...(expectedGrantId && { expected_grant_id: expectedGrantId }),
      allow: ["discussion"],
      question: "先核对原稿，不自动发送",
      materials: [{ kind: "draft", id: a.chapter, revision: 2 }],
      chapter_id: a.chapter,
      ...(enable && { director_chat: true })
    },
    "cli.grant.create:" + uuid()
  );
  expect(issued.status).toBe(201);
  return z.object({ data: CliGrantSchema }).parse(issued.body).data;
}
const turn = z.object({ turn_id: z.uuid() });
function ask(basis_id: string, expected_revision = 0, content = "潮水什么时候退？") {
  return { basis_id, expected_revision, client_message_id: uuid(), content };
}
function reply(basis_id: string, expected_revision = 0, content = "灯熄时。") {
  return { basis_id, expected_revision, content, executor: "codex" };
}
const turns = "director/turns";
function answer(secret: string, id: string, body: object, operationId = uuid()) {
  return f.cli(secret, turns + "/" + id + "/reply", body, "cli.director.reply:" + operationId);
}
function question(secret: string, body: object, operationId = uuid()) {
  return f.cli(secret, turns, body, "cli.director.chat:" + operationId);
}
function readTurn(result: { body: unknown }) {
  return z.object({ data: turn }).parse(result.body).data.turn_id;
}
async function verify(a: CliAuthor, n: number) {
  const [state] = await f.admin`SELECT revision,
 (SELECT count(*)::int FROM conversation_messages WHERE project_id=${a.project}) AS messages,
 (SELECT count(*)::int FROM event_store WHERE project_id=${a.project} AND kind='conversation.message_added' AND kind_version=2) AS events,
 (SELECT count(*)::int FROM event_store WHERE project_id=${a.project} AND kind LIKE 'agent.%') AS tasks,
 (SELECT count(*)::int FROM llm_usage_events WHERE tenant_id=${a.tenantId}) AS usage,
 (SELECT count(*)::int FROM quota_monthly_buckets WHERE tenant_id=${a.tenantId}) AS quota,
 (SELECT draft_revision FROM chapters WHERE id=${a.chapter}) AS draft
 FROM conversations WHERE project_id=${a.project}`;
  expect(state).toEqual({ revision: n, messages: n, events: n, tasks: 0, usage: 0, quota: 0, draft: 2 });
}

it("前台与网页登录在同一主会话接两轮，丢响应只查原键，普通讨论不产生消息", async () => {
  const a = await author();
  await withTerminal(f.origin, async ({ send, code }) => {
    const g = await grant(a, code);
    const basis_id = g.basis_id;
    const statuses = () => send({ op: "status" });
    expect(await statuses()).toMatchObject({
      director_chat: true,
      conversation_revision: 0,
      pending_turn_id: null
    });
    const check = async (command: { operation_id: string; op: string }) => {
      drop = command.op === "director.chat" ? "chat" : "reply";
      try {
        expect(await send(command)).toEqual({ error_code: "system.dependency_unavailable" });
        expect(drop).toBeNull();
        return await send({ op: "receipt", operation_id: command.operation_id });
      } finally {
        drop = null;
      }
    };
    for (const i of [0, 2]) {
      const content = i ? "为什么要等灯熄？" : "潮水什么时候退？";
      const input = ask(basis_id, i, content);
      const chatId = uuid();
      const chat =
        i === 0
          ? await check({ op: "director.chat", operation_id: chatId, ...input })
          : z
              .object({ data: turn.loose() })
              .parse(
                (
                  await f.web(
                    a,
                    a.grants + "/" + g.grant_id + "/" + turns,
                    input,
                    "cli.director.chat:" + chatId
                  )
                ).body
              ).data;
      const { turn_id } = turn.parse(chat);
      expect(chat).toMatchObject({
        operation: "cli.director.chat",
        operation_id: chatId,
        client_message_id: input.client_message_id,
        conversation_revision: i,
        content,
        basis_id
      });
      expect(await send({ op: "receipt", operation_id: chatId })).toEqual(chat);
      expect(await statuses()).toMatchObject({ conversation_revision: i, pending_turn_id: turn_id });
      await verify(a, i);
      const text = i ? "灯芯遇水才会灭。" : "灯熄时。";
      const executor = i ? "antigravity" : "codex";
      const command = {
        op: "director.reply",
        operation_id: uuid(),
        turn_id,
        ...reply(basis_id, i, text),
        executor
      };
      const result = i ? await send(command) : await check(command);
      expect(result).toMatchObject({
        operation: "cli.director.reply",
        operation_id: command.operation_id,
        turn_id,
        basis_id,
        source: "external_cli",
        executor,
        conversation_revision: i + 2,
        user_sequence: i + 1,
        assistant_sequence: i + 2,
        user_message_id: input.client_message_id
      });
      expect(await send({ op: "receipt", operation_id: command.operation_id })).toEqual(result);
      const id = z.object({ assistant_message_id: z.uuid() }).parse(result).assistant_message_id;
      const rows =
        await f.admin`SELECT m.id,m.role,m.sequence,m.reply_to_message_id,m.task_id,m.content,e.payload->>'task_id' AS event_task
 FROM conversation_messages m JOIN event_store e ON e.project_id=m.project_id AND e.payload->>'message_id'=m.id::text
 WHERE m.project_id=${a.project} AND m.task_id=${turn_id} ORDER BY m.sequence`;
      expect(rows).toEqual([
        {
          id: input.client_message_id,
          role: "user",
          sequence: i + 1,
          reply_to_message_id: null,
          task_id: turn_id,
          content,
          event_task: turn_id
        },
        {
          id,
          role: "director",
          sequence: i + 2,
          reply_to_message_id: input.client_message_id,
          task_id: turn_id,
          content: text,
          event_task: turn_id
        }
      ]);
      expect(await statuses()).toMatchObject({ conversation_revision: i + 2, pending_turn_id: null });
    }
    await send({ op: "submit", operation_id: uuid(), basis_id, kind: "discussion", text: "保留为建议" });
    await verify(a, 4);
  });
}, 30000);

it("#522 五种执行方逐轮保真，混合历史完整分页，换署名和撤权都不能改写原件", async () => {
  const a = await author();
  const p = pairing();
  const g = await grant(a, p.code);
  const executors = ["codex", "antigravity", "codex_subagent", "claude_code", "external_agent"];
  const messageIds: string[] = [];
  const keys: string[] = [];
  for (const [i, executor] of executors.entries()) {
    const id = readTurn(await question(p.secret, ask(g.basis_id, i * 2)));
    const input = { ...reply(g.basis_id, i * 2), executor };
    const key = uuid();
    keys.push(key);
    if (i === 0) {
      for (const invalid of [undefined, null, "unknown", "Codex"]) {
        expect(await answer(p.secret, id, { ...input, executor: invalid }, key)).toMatchObject({
          status: 400,
          body: { error_code: "request.validation_failed" }
        });
      }
      await verify(a, 0);
    }
    const accepted = await answer(p.secret, id, input, key);
    expect(accepted.status, executor).toBe(201);
    const receipt = z.object({ data: CliReplyReceiptSchema }).parse(accepted.body).data;
    expect(receipt).toMatchObject({ executor, operation_id: key, turn_id: id, source: "external_cli" });
    messageIds.push(receipt.user_message_id, receipt.assistant_message_id);
    expect(await answer(p.secret, id, input, key)).toMatchObject({ status: 201, body: { data: receipt } });
    expect(await f.cli(p.secret, "receipts/" + key)).toMatchObject({ status: 200, body: { data: receipt } });
    expect(
      await answer(p.secret, id, { ...input, executor: i === 0 ? "codex_subagent" : "codex" }, key)
    ).toMatchObject({
      status: 409,
      body: { error_code: "request.idempotency_conflict" }
    });
  }
  const rows =
    await f.admin`SELECT executor FROM cli_director_turns WHERE grant_id=${g.grant_id} ORDER BY expected_revision`;
  expect(rows).toEqual(executors.map((executor) => ({ executor })));
  const revoke = await f.web(a, a.grants + "/" + g.grant_id + "/revoke", {}, "cli.grant.revoke:" + uuid());
  expect(revoke.status).toBe(200);
  for (const key of keys)
    expect(await f.cli(p.secret, "receipts/" + key)).toMatchObject({
      status: 401,
      body: { error_code: "cli.grant_invalid" }
    });
  const web = await f.web(a, "/api/v1/projects/" + a.project + "/director/messages?include_source=true");
  const page = z.object({ data: SourcedDirectorHistorySchema }).parse(web.body).data;
  const expected = executors.flatMap((x) => [x, x]);
  expect(page.messages.map((m) => m.executor)).toEqual(expected.toReversed());
  expect(page.messages.map((m) => m.id)).toEqual(messageIds.toReversed());
  // 每个值单独合法也不能让同一问答出现两种署名。
  const mismatched = page.messages.map((m, i) => (i === 0 ? { ...m, executor: "codex" } : m));
  expect(SourcedDirectorHistorySchema.safeParse({ ...page, messages: mismatched }).success).toBe(false);
  // 新进程仅能看重新勾选的问答。CLI 的页内顺序与网页相反，均须保留成对署名。
  await withTerminal(
    f.origin,
    async ({ send, code }) => {
      expect(
        (
          await f.web(
            a,
            a.grants,
            {
              pair_code: code,
              question: "核对问答",
              materials: [],
              allow: [],
              history_message_ids: messageIds
            },
            "cli.grant.create:" + uuid()
          )
        ).status
      ).toBe(201);
      const read = async (limit: number, cursor?: string) =>
        CliHistorySchema.safeExtend({
          next_cursor: z.string().nullable()
        }).parse(await send({ op: "director.history", limit, cursor }));
      const head = await read(3);
      expect(head.messages.map((m) => m.executor)).toEqual(expected.slice(4));
      const tail = await read(3, z.string().parse(head.next_cursor));
      expect(tail.messages.map((m) => m.executor)).toEqual(expected.slice(0, 4));
      expect(tail.next_cursor).toBeNull();
      const { next_cursor, ...all } = await read(5);
      expect(next_cursor).toBeNull();
      expect(all.messages.map((m) => m.id)).toEqual(messageIds);
      const changed = all.messages.map((m, i) => (i === 0 ? { ...m, executor: "antigravity" } : m));
      expect(CliHistorySchema.safeParse({ ...all, messages: changed }).success).toBe(false);
    },
    "isolated"
  );
  await verify(a, 10);
}, 30000);

async function withBusyMain(a: CliAuthor, work: () => Promise<void>) {
  const [main] = await f.admin`SELECT id FROM conversations WHERE project_id=${a.project}`;
  const lease = await f.leaseService.acquire(a.tenantId, z.object({ id: z.uuid() }).parse(main).id);
  if (!lease.acquired) throw new Error("等待外部回复不应占主会话");
  try {
    await work();
  } finally {
    expect(await f.leaseService.release(lease.lease)).toBe(true);
  }
}

it("同版双问和双答只提交一对，旧轮失效，另一授权只能重提", async () => {
  const a = await author(),
    p = pairing(),
    other = pairing();
  const h = await grant(a, other.code);
  const pending = readTurn(await question(other.secret, ask(h.basis_id)));
  const g = await grant(a, p.code, true, h.grant_id);
  expect((await answer(p.secret, pending, reply(g.basis_id))).status).toBe(404);
  const requests = await Promise.all([
    question(p.secret, ask(g.basis_id)),
    question(p.secret, ask(g.basis_id))
  ]);
  expect(requests.map((r) => r.status).sort()).toEqual([201, 409]);
  expect(requests.find((r) => r.status === 409)?.body).toMatchObject({
    error_code: "director.turn_in_progress"
  });
  const selected = requests.find((r) => r.status === 201);
  if (!selected) throw new Error("提问失败");
  const t = readTurn(selected);
  expect((await answer(other.secret, t, reply(h.basis_id))).status).toBe(401);
  // 先获得真实租约的请求在写入前等竞争者返回。两者都看到原版本，
  // 不再由 HTTP 请求到达的先后决定核对的是哪一种 409。
  const attempts = [reply(g.basis_id), reply(g.basis_id, 0, "天亮时。")].map((body) => {
    const id = uuid();
    return { id, send: () => answer(p.secret, t, body, id) };
  });
  let resume!: () => void;
  const waiting = new Promise<void>((resolve) => {
    resume = resolve;
  });
  const acquire = f.leaseService.acquire.bind(f.leaseService);
  const barrier = vi.spyOn(f.leaseService, "acquire").mockImplementation(async (...args) => {
    const lease = await acquire(...args);
    if (lease.acquired) await waiting;
    return lease;
  });
  let replies;
  try {
    replies = await Promise.all(attempts.map((attempt) => attempt.send().finally(resume)));
  } finally {
    resume();
    barrier.mockRestore();
  }
  expect(replies.map((r) => r.status).sort()).toEqual([201, 409]);
  expect(replies.find((r) => r.status === 409)?.body).toMatchObject({
    error_code: "director.turn_in_progress"
  });
  // 主会话已经推进。原先忙的回答按同一操作号再试，才是旧轮失效。
  await verify(a, 2);
  const late = attempts[replies.findIndex((r) => r.status === 409)];
  if (!late) throw new Error("未找到竞争中的回答");
  const stale = { status: 409, body: { error_code: "director.turn_superseded" } };
  // 版本已改变时，即便另一写者正占用主会话，也不能提示旧轮稍后可继续。
  await withBusyMain(a, async () => {
    expect(await late.send()).toMatchObject(stale);
  });
  expect(await answer(p.secret, t, reply(g.basis_id))).toMatchObject(stale);
  expect((await f.cli(p.secret, "receipts/" + late.id)).status).toBe(404);
  expect((await answer(other.secret, pending, reply(h.basis_id))).body).toMatchObject({
    error_code: "cli.grant_invalid"
  });
  const fresh = pairing();
  const next = await grant(a, fresh.code, true, g.grant_id);
  expect((await answer(fresh.secret, t, reply(next.basis_id, 2))).status).toBe(404);
  expect((await question(fresh.secret, ask(next.basis_id, 2))).status).toBe(201);
  await verify(a, 2);
});

it("未勾选时关闭，换稿和撤权后拒绝原轮与原回执", async () => {
  const a = await author(),
    p = pairing(),
    q = pairing();
  const h = await grant(a, q.code, false);
  expect((await question(q.secret, ask(h.basis_id))).status).toBe(403);
  const g = await grant(a, p.code, true, h.grant_id);
  const id = uuid(),
    t = readTurn(await question(p.secret, ask(g.basis_id), id));
  await f.admin`UPDATE chapters SET draft_revision=3 WHERE id=${a.chapter}`;
  expect((await answer(p.secret, t, reply(g.basis_id))).body).toMatchObject({
    error_code: "cli.basis_changed"
  });
  expect((await f.cli(p.secret, "receipts/" + id)).status).toBe(200);
  expect(
    (await f.web(a, a.grants + "/" + g.grant_id + "/revoke", {}, "cli.grant.revoke:" + uuid())).status
  ).toBe(200);
  expect((await answer(p.secret, t, reply(g.basis_id))).status).toBe(401);
  expect((await f.cli(p.secret, "receipts/" + id)).status).toBe(401);
  expect(await f.admin`SELECT id FROM conversation_messages WHERE project_id=${a.project}`).toHaveLength(0);
});

it("登记、回答和建议共享操作号，重放不再取主租约，原文与执行方均参与校验", async () => {
  const a = await author(),
    p = pairing(),
    g = await grant(a, p.code);
  const chat = ask(g.basis_id),
    askKey = uuid(),
    answerKey = uuid(),
    noteKey = uuid();
  const submit = (id: string) =>
    f.cli(
      p.secret,
      "contributions",
      { basis_id: g.basis_id, kind: "discussion", text: "单存建议" },
      "cli.contribution.create:" + id
    );
  const conflict = { status: 409, body: { error_code: "request.idempotency_conflict" } };
  expect((await submit(noteKey)).status).toBe(201);
  expect(await question(p.secret, chat, noteKey)).toMatchObject(conflict);
  const first = await question(p.secret, chat, askKey);
  const id = readTurn(first);
  expect(await submit(askKey)).toMatchObject(conflict);
  expect(await question(p.secret, { ...chat, content: "把伏笔换一下" }, askKey)).toMatchObject(conflict);
  const body = reply(g.basis_id);
  expect(await answer(p.secret, id, body, askKey)).toMatchObject(conflict);
  expect(await answer(p.secret, id, body, noteKey)).toMatchObject(conflict);
  const accepted = await answer(p.secret, id, body, answerKey);
  expect(accepted.status).toBe(201);
  expect(await submit(answerKey)).toMatchObject(conflict);
  expect(await answer(p.secret, id, { ...body, executor: "codex_subagent" }, answerKey)).toMatchObject(
    conflict
  );
  expect(await question(p.secret, { ...chat, expected_revision: 2 })).toMatchObject({
    status: 409,
    body: { error_code: "director.message_id_conflict" }
  });
  const spy = vi.spyOn(f.leaseService, "acquire");
  try {
    const read = (r: { body: unknown }) => z.object({ data: z.unknown() }).parse(r.body).data;
    expect(read(await question(p.secret, chat, askKey))).toEqual(read(first));
    expect(read(await answer(p.secret, id, body, answerKey))).toEqual(read(accepted));
    expect(spy).not.toHaveBeenCalled();
  } finally {
    spy.mockRestore();
  }
  expect(
    (await f.admin`SELECT operation_id FROM cli_operation_ids WHERE grant_id=${g.grant_id}`)
      .map((row) => z.uuid().parse(row["operation_id"]))
      .sort()
  ).toEqual([askKey, answerKey, noteKey].sort());
  await verify(a, 2);
});

it("主租约忙或在完成写入后丢失都不留半对消息，原键仍能重试", async () => {
  const a = await author(),
    p = pairing(),
    g = await grant(a, p.code);
  const t = readTurn(await question(p.secret, ask(g.basis_id)));
  const key = uuid();
  const send = () => answer(p.secret, t, reply(g.basis_id), key);
  await withBusyMain(a, async () => {
    expect(await send()).toMatchObject({ status: 409, body: { error_code: "director.turn_in_progress" } });
  });
  const owner = f.leaseService.isOwner.bind(f.leaseService);
  const spy = vi
    .spyOn(f.leaseService, "isOwner")
    .mockImplementationOnce(owner)
    .mockImplementationOnce(async (handle) => {
      expect(await f.leaseService.release(handle)).toBe(true);
      return owner(handle);
    });
  try {
    expect(await send()).toMatchObject({
      status: 503,
      body: { error_code: "system.dependency_unavailable" }
    });
    expect(spy).toHaveBeenCalledTimes(2);
  } finally {
    spy.mockRestore();
  }
  await verify(a, 0);
  expect((await f.cli(p.secret, "receipts/" + key)).status).toBe(404);
  expect((await f.cli(p.secret)).body).toMatchObject({
    data: { pending_turn_id: t, conversation_revision: 0 }
  });
  expect(
    await f.admin`SELECT operation_id FROM cli_operation_ids WHERE grant_id=${g.grant_id} AND operation_id=${key}`
  ).toHaveLength(0);
  expect((await send()).status).toBe(201);
  await verify(a, 2);
});
it("输入和输出安全、阶段、网页身份和用户许可不能用操作号绕开", async () => {
  const a = await author(),
    b = await author(),
    p = pairing(),
    g = await grant(a, p.code);
  const text = "示例拦截词";
  const web = a.grants + "/" + g.grant_id + "/" + turns;
  const input = ask(g.basis_id);
  expect((await f.web(b, web, input, "cli.director.chat:" + uuid())).status).toBe(404);
  expect(
    (await f.web(a, web, input, "cli.director.chat:" + uuid(), { "X-CSRF-Token": "incorrect" })).status
  ).toBe(403);
  expect((await question(p.secret, { ...input, content: "a".repeat(4001) })).status).toBe(400);
  expect((await question(p.secret, { ...input, actor_id: a.userId })).status).toBe(400);
  expect((await question(p.secret, { ...input, content: text })).body).toMatchObject({
    error_code: "content_safety.blocked"
  });
  await f.admin`UPDATE projects SET status='WRITING' WHERE id=${a.project}`;
  expect(await question(p.secret, input)).toMatchObject({
    status: 409,
    body: { error_code: "project.invalid_transition" }
  });
  await f.admin`UPDATE projects SET status='OUTLINE' WHERE id=${a.project}`;
  const t = readTurn(await question(p.secret, input));
  expect((await answer(p.secret, t, { ...reply(g.basis_id), executor: "platform" })).status).toBe(400);
  expect((await answer(p.secret, t, reply(g.basis_id, 0, "   "))).status).toBe(400);
  expect((await answer(p.secret, t, reply(g.basis_id, 0, "甲".repeat(15000)))).status).toBe(413);
  expect((await answer(p.secret, t, reply(g.basis_id, 0, text))).body).toMatchObject({
    error_code: "content_safety.blocked"
  });
  const audits =
    await f.admin`SELECT actor_type,payload FROM event_store WHERE project_id=${a.project} AND kind='content_safety.blocked'`;
  expect(audits.map((e) => z.string().parse(e["actor_type"])).sort()).toEqual(["director", "user"]);
  expect(JSON.stringify(audits)).not.toContain(text);
  await verify(a, 0);
  expect((await answer(p.secret, t, reply(g.basis_id))).status).toBe(201);
  await verify(a, 2);
  const [rights] = await f.admin`SELECT
 has_column_privilege(${roles.app},'cli_grants','director_chat','UPDATE') AS expand,
 has_column_privilege(${roles.app},'cli_director_turns','question','UPDATE') AS edit,
 has_table_privilege(${roles.app},'cli_director_turns','DELETE') AS erase,
 has_table_privilege(${roles.system},'cli_director_turns','SELECT') AS scan,
 has_table_privilege(${roles.app},'cli_operation_ids','SELECT') AS keys`;
  expect(rights).toEqual({ expand: false, edit: false, erase: false, scan: false, keys: false });
});

it.each(["chat", "submit", "reply"] as const)(
  "登记共同操作号时跨过授权期限，%s 必须整体回滚",
  async (kind) => {
    const a = await author(),
      p = pairing(),
      g = await grant(a, p.code);
    const id = kind === "reply" ? readTurn(await question(p.secret, ask(g.basis_id))) : null;
    const op = uuid();
    const send = () =>
      id
        ? answer(p.secret, id, reply(g.basis_id), op)
        : kind === "chat"
          ? question(p.secret, ask(g.basis_id), op)
          : f.cli(
              p.secret,
              "contributions",
              { basis_id: g.basis_id, kind: "discussion", text: "等待中的建议" },
              "cli.contribution.create:" + op
            );
    let pending: ReturnType<CliFixture["cli"]> | undefined;
    // 业务行的 RLS 已检查，直到 AFTER 触发器才在登记表等待。
    await f.admin`UPDATE cli_grants SET expires_at=clock_timestamp()+interval '1.5 seconds' WHERE id=${g.grant_id}`;
    await f.admin.begin(async (tx) => {
      await tx`LOCK TABLE cli_operation_ids IN SHARE MODE`;
      pending = send();
      for (let i = 0; i < 140; i++) {
        const [row] =
          await tx`SELECT EXISTS(SELECT FROM pg_locks WHERE NOT granted AND relation='cli_operation_ids'::regclass AND pg_backend_pid()=ANY(pg_blocking_pids(pid))) AS held`;
        if (row?.["held"] === true) {
          await tx`SELECT pg_sleep_until(expires_at+interval '5 milliseconds') FROM cli_grants WHERE id=${g.grant_id}`;
          return;
        }
        await tx`SELECT pg_sleep(0.01)`;
      }
      throw new Error("未观测到操作号登记等待");
    });
    if (!pending) throw new Error("未发送请求");
    expect(await pending).toMatchObject({ status: 401, body: { error_code: "cli.grant_invalid" } });
    expect(await f.admin`SELECT operation_id FROM cli_operation_ids WHERE operation_id=${op}`).toHaveLength(
      0
    );
    expect(
      await f.admin`SELECT id FROM idempotency_keys WHERE user_id=${a.userId} AND status='succeeded' AND idempotency_key LIKE ${"%:" + op}`
    ).toHaveLength(0);
    expect(await f.admin`SELECT id FROM cli_contributions WHERE grant_id=${g.grant_id}`).toHaveLength(0);
    expect(
      await f.admin`SELECT id FROM cli_director_turns WHERE grant_id=${g.grant_id} AND reply_operation_id IS NULL`
    ).toHaveLength(id ? 1 : 0);
    await verify(a, 0);
  },
  15000
);
