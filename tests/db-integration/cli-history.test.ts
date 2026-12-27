/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：核对主会话完整问答的显式许可、外部对话来源和跨授权历史隔离。
 */

import { beforeAll, afterAll, it, expect } from "vitest";
import { z } from "zod";
import {
  createUuidV7 as uuid,
  CLI_FRAME_BYTES,
  CliGrantSchema,
  CliChatReceiptSchema,
  CliReplyReceiptSchema
} from "@narrative-maestro/shared";
import { revokeSingle, openCliFixture, pairing, type CliFixture, type CliAuthor } from "./cli-fixture.ts";
import { roles } from "./test-roles.ts";
import { entry, local, grantKey } from "./cli-session-fixture.ts";
import { readResult } from "../../scripts/maestro/results.ts";
import { sendFrame } from "../../scripts/maestro/transport.ts";

let f: CliFixture;
beforeAll(async () => {
  f = await openCliFixture();
});
afterAll(async () => {
  await f.close();
});

async function book(clues = ["钟楼", "帘后私信", "雁阵"], answer?: string) {
  const a = await f.author("跨河的灯");
  const conversation = uuid();
  await f.admin`INSERT INTO conversations(id,tenant_id,project_id,context_snapshot) VALUES(${conversation},${a.tenantId},${a.project},'{"secret":"不共享的上下文"}')`;
  const pairs = [];
  for (const [i, clue] of clues.entries()) {
    const user = uuid(),
      director = uuid(),
      task = uuid();
    await f.admin`INSERT INTO conversation_messages(id,tenant_id,project_id,conversation_id,sequence,role,content,task_id,reply_to_message_id)
  VALUES(${user},${a.tenantId},${a.project},${conversation},${i * 2 + 1},'user',${clue + "在哪里？"},${task},null),
  (${director},${a.tenantId},${a.project},${conversation},${i * 2 + 2},'director',${answer ?? clue + "在湖心。"},${task},${user})`;
    await f.admin`UPDATE conversations SET revision=${i * 2 + 2},last_message_id=${director} WHERE id=${conversation}`;
    pairs.push([user, director]);
  }
  return { a, pairs, share: [...(pairs[0] ?? []), ...(pairs[2] ?? [])] };
}
function create(a: CliAuthor, code: string, ids: string[], chat = false, key = uuid(), draft = false) {
  return f.web(
    a,
    a.grants,
    {
      pair_code: code,
      question: "查阅讨论",
      materials: draft ? [{ kind: "draft", id: a.chapter, revision: 2 }] : [],
      allow: [],
      history_message_ids: ids,
      director_chat: chat
    },
    "cli.grant.create:" + key
  );
}
async function issue(a: CliAuthor, ids: string[], chat = false, draft = false) {
  const p = pairing();
  const grant = await create(a, p.code, ids, chat, uuid(), draft);
  expect(grant.status).toBe(201);
  return { ...p, ...z.object({ data: CliGrantSchema }).parse(grant.body).data };
}
const history = "director/history";
const read = z.object({
  data: z.object({
    conversation_revision: z.number(),
    messages: z.array(
      z.object({
        id: z.string(),
        role: z.string(),
        sequence: z.number(),
        content: z.string(),
        reply_to_message_id: z.string().nullable(),
        source: z.string()
      })
    ),
    pending_turn: z.unknown()
  }),
  page: z.object({ next_cursor: z.string().nullable() })
});
async function sharedHistory(clues: string[], answer: string) {
  const { a, pairs } = await book(clues, answer);
  const client = entry();
  expect((await local(f, client.begin)).status).toBe(201);
  expect(
    (await f.web(a, a.grants, { ...client.grant, history_message_ids: pairs.flat() }, grantKey())).status
  ).toBe(201);
  return { client, pairs };
}

it("v2 按编码后整帧大小切分合法的 100 组长问答，前台可从最早一对继续翻页", async () => {
  const question = "问".repeat(3996),
    answer = "答".repeat(10498) + '"\n';
  const { client, pairs } = await sharedHistory(Array<string>(100).fill(question), answer);
  const page = async (cursor?: string) => {
    const query = { limit: 100, ...(cursor && { cursor }) };
    // 经过原生前台的真实字节流上限，不能先不设限地读取再重编码。
    const result = await readResult({ op: "director.history", ...query }, 2, (schema) =>
      sendFrame(
        {
          port: Number(new URL(f.origin).port),
          signal: new AbortController().signal,
          body: JSON.stringify(client.frame("director.history", query)),
          limit: CLI_FRAME_BYTES,
          success: 200
        },
        schema
      )
    );
    if (!("messages" in result)) throw new Error("没有收到历史");
    return result;
  };
  const first = await page();
  expect(first.messages.length).toBeLessThan(200);
  expect(first.messages.length).toBeGreaterThan(0);
  const second = await page(z.string().parse(first.next_cursor));
  expect(second.next_cursor).toBeNull();
  const messages = [...second.messages, ...first.messages];
  expect(Buffer.byteLength(JSON.stringify(messages))).toBeGreaterThan(CLI_FRAME_BYTES);
  expect(messages.map((m) => m.id)).toEqual(pairs.flat());
  expect(messages.every((m) => m.content === (m.role === "user" ? question + "在哪里？" : answer))).toBe(
    true
  );
});

it("同一批 99 组问答恰好一帧可完整返回，limit 多一位时只少最旧一对", async () => {
  const count = 99;
  const seed = async (clues: string[]) => {
    const { client } = await sharedHistory(clues, "答".repeat(10200));
    return async (limit: number) => {
      const response = await local(f, client.frame("director.history", { limit }));
      expect(response.status).toBe(200);
      return { size: Buffer.byteLength(JSON.stringify(response.body)), ...read.parse(response.body) };
    };
  };
  // 保持消息数、序号和固定长度的 UUID 不变，先实测封套开销，只填充问题内容。
  const measure = await seed(Array<string>(count).fill(""));
  const remaining = CLI_FRAME_BYTES - (await measure(count)).size;
  const exact = await seed(
    Array.from({ length: count }, (_, i) => {
      const bytes = Math.floor(remaining / count) + (i < remaining % count ? 1 : 0);
      return "问".repeat(Math.floor(bytes / 3)) + "?".repeat(bytes % 3);
    })
  );
  const full = await exact(99);
  expect(full.size).toBe(CLI_FRAME_BYTES);
  expect(full.data.messages).toHaveLength(198);
  expect(full.page.next_cursor).toBeNull();
  const clipped = await exact(100);
  expect(clipped.size).toBeLessThanOrEqual(CLI_FRAME_BYTES);
  expect(clipped.page.next_cursor).not.toBeNull();
  expect(clipped.data.messages.map((m) => m.id)).toEqual(full.data.messages.slice(2).map((m) => m.id));
});

it("只读两组获准历史，按完整问答分页，消息与游标不得跨许可", async () => {
  const { a, share } = await book();
  const g = await issue(a, share);
  const result = await f.cli(g.secret, history + "?limit=1");
  expect(result.status).toBe(200);
  expect(result.cache).toBe("no-store");
  const head = read.parse(result.body);
  expect(head.data).toMatchObject({ conversation_revision: 6, pending_turn: null });
  expect(head.data.messages.map((m) => m.id)).toEqual(share.slice(-2));
  expect(head.data.messages.map((m) => m.sequence)).toEqual([5, 6]);
  expect(head.data.messages[1]?.reply_to_message_id).toBe(share[2]);
  expect(head.data.messages.every((m) => m.source === "platform")).toBe(true);
  expect(JSON.stringify(result.body)).not.toMatch(
    /帘后私信|不共享的上下文|task_id|pair_code|user_id|tenant_id|grant_id|proposal/u
  );
  const cursor = z.string().parse(head.page.next_cursor);
  const next = history + "?limit=1&cursor=" + cursor;
  const tail = read.parse((await f.cli(g.secret, next)).body);
  expect(tail.data.messages.map((m) => m.id)).toEqual(share.slice(0, 2));
  expect(tail.page.next_cursor).toBeNull();
  expect(
    (
      await f.cli(
        g.secret,
        "director/turns",
        { expected_revision: 6, content: "误发", basis_id: g.basis_id, client_message_id: uuid() },
        "cli.director.chat:" + uuid()
      )
    ).status
  ).toBe(403);
  expect(
    (await f.web(a, a.grants + "/" + g.grant_id + "/revoke", {}, "cli.grant.revoke:" + uuid())).status
  ).toBe(200);
  expect((await f.cli(g.secret, next)).status).toBe(401);
  const other = await issue(a, share);
  expect(await f.cli(other.secret, next)).toMatchObject({
    status: 400,
    body: { error_code: "request.invalid_cursor" }
  });
  await revokeSingle(f, a, other.grant_id);
  const nothing = await issue(a, []);
  expect((await f.cli(nothing.secret, history)).status).toBe(403);
});

it("半对、重复、拼接、跨账号和未知消息都不能取得授权，原码仍可授权整对", async () => {
  const { a, share } = await book(),
    b = await book(),
    p = pairing();
  for (const ids of [share.slice(0, 1), [...share, ...share], share.slice(1, 3), b.share, [uuid(), uuid()]]) {
    const result = await create(a, p.code, ids);
    expect(result.status).toBe(ids.length % 2 || new Set(ids).size !== ids.length ? 400 : 404);
    expect(JSON.stringify(result.body)).not.toMatch(/钟楼|帘后私信|雁阵/u);
  }
  const key = uuid();
  const first = await create(a, p.code, share, false, key);
  expect(first.status).toBe(201);
  const again = await create(a, p.code, [...share].reverse(), false, key);
  expect(again.status).toBe(201);
  expect((await create(a, p.code, share.slice(0, 2), false, key)).status).toBe(409);
  const [rights] =
    await f.admin`SELECT has_column_privilege(${roles.app},'cli_grants','history_message_ids','UPDATE') AS expand`;
  expect(rights).toEqual({ expand: false });
});

it("单独允许对话只看本次原轮，新授权只能按作者实际选择续接，换稿停止历史读取", async () => {
  const { a } = await book(),
    g = await issue(a, [], true);
  const empty = read.parse((await f.cli(g.secret, history)).body);
  expect(empty.data.messages).toHaveLength(0);
  const body = {
    client_message_id: uuid(),
    expected_revision: 6,
    basis_id: g.basis_id,
    content: "接下去写什么？"
  };
  const sent = await f.web(
    a,
    a.grants + "/" + g.grant_id + "/director/turns",
    body,
    "cli.director.chat:" + uuid()
  );
  const question = z.object({ data: CliChatReceiptSchema }).parse(sent.body).data;
  const current = read.parse((await f.cli(g.secret, history)).body);
  expect(current.data.pending_turn).toMatchObject({
    turn_id: question.turn_id,
    content: body.content,
    expected_revision: 6,
    client_message_id: body.client_message_id,
    basis_id: g.basis_id
  });
  const replied = await f.cli(
    g.secret,
    "director/turns/" + question.turn_id + "/reply",
    { basis_id: g.basis_id, expected_revision: 6, executor: "codex", content: "从渡口开始。" },
    "cli.director.reply:" + uuid()
  );
  const answer = z.object({ data: CliReplyReceiptSchema }).parse(replied.body).data;
  const ids = [answer.user_message_id, answer.assistant_message_id];
  const next = read.parse((await f.cli(g.secret, history)).body);
  expect(next.data.messages.map((m) => m.id)).toEqual(ids);
  expect(next.data.messages.every((m) => m.source === "external_cli")).toBe(true);
  expect(next.data.pending_turn).toBeNull();
  expect(next.data.conversation_revision).toBe(8);
  await revokeSingle(f, a, g.grant_id);
  const peer = await issue(a, [], true);
  expect(read.parse((await f.cli(peer.secret, history)).body).data).toMatchObject({
    messages: [],
    pending_turn: null
  });
  await revokeSingle(f, a, peer.grant_id);
  const selected = await issue(a, ids, false, true);
  expect(read.parse((await f.cli(selected.secret, history)).body).data.messages).toEqual(next.data.messages);
  const path = "/api/v1/projects/" + a.project + "/director/messages?include_source=true&limit=1";
  const full = await f.web(a, path);
  expect(full.status).toBe(200);
  expect(full.cache).toBe("no-store");
  expect(full.body).toMatchObject({
    data: {
      conversation_revision: 8,
      messages: [
        {
          id: answer.assistant_message_id,
          reply_to_message_id: answer.user_message_id,
          source: "external_cli",
          executor: "codex"
        },
        { id: answer.user_message_id, source: "external_cli" }
      ]
    }
  });
  const disabled = await openCliFixture(undefined, undefined, false);
  try {
    const reopened = await disabled.web(a, path);
    expect(reopened).toMatchObject({ status: 200, cache: "no-store" });
    expect(reopened.body).toMatchObject({
      data: {
        messages: [
          { id: answer.assistant_message_id, source: "external_cli", executor: "codex" },
          { id: answer.user_message_id, source: "external_cli", executor: "codex" }
        ]
      }
    });
    expect((await disabled.web(await f.author(), path)).status).toBe(404);
    expect((await disabled.web(a, path, undefined, undefined, { Cookie: "" })).status).toBe(401);
    expect((await disabled.web(a, a.grants)).status).toBe(404);
    expect((await disabled.cli(selected.secret, history)).status).toBe(404);
  } finally {
    await disabled.close();
  }
  await f.admin`UPDATE chapters SET draft_revision=3 WHERE id=${a.chapter}`;
  expect((await f.cli(selected.secret, history)).body).toMatchObject({ error_code: "cli.basis_changed" });
  const stranger = await f.author();
  expect((await f.web(stranger, path)).status).toBe(404);
  expect((await f.web(a, path)).status).toBe(200);
});

it("临时库的普通应用角色也不能跳过服务层把拼接的问答灌进授权", async () => {
  const { a, share } = await book();
  const g = await issue(a, []),
    next = pairing();
  const direct = (ids: string[]) =>
    f.admin.begin(async (tx) => {
      await tx`SET LOCAL ROLE ${tx(roles.app)}`;
      await tx`SELECT set_config('app.tenant_id',${a.tenantId},true),set_config('app.user_id',${a.userId},true)`;
      return tx`INSERT INTO cli_grants(id,tenant_id,user_id,project_id,pair_code,session_digest,basis_id,
      question,materials,allowed,created_at,expires_at,history_message_ids)
      SELECT ${uuid()},tenant_id,user_id,project_id,${next.code},session_digest,${uuid()},question,
      materials,allowed,created_at,expires_at,${tx.array(ids)}::uuid[] FROM cli_grants WHERE id=${g.grant_id} RETURNING id`;
    });
  await expect(direct(share.slice(1, 3))).rejects.toMatchObject({ code: "42501" });
  await expect(direct([...share, ...share])).rejects.toMatchObject({ code: "42501" });
  await expect(direct(share)).rejects.toMatchObject({
    code: "23505",
    constraint_name: "cli_single_active_book"
  });
  await revokeSingle(f, a, g.grant_id);
  expect(await direct(share)).toHaveLength(1);
  expect(read.parse((await f.cli(next.secret, history)).body).data.messages.map((m) => m.id)).toEqual(share);
});

it("授权过期发生在主消息读取等待期间，既不返回旧问答也不返回待答正文", async () => {
  const { a, share } = await book(),
    g = await issue(a, share, true);
  const asked = await f.cli(
    g.secret,
    "director/turns",
    {
      content: "从石阶开始吗？",
      expected_revision: 6,
      client_message_id: uuid(),
      basis_id: g.basis_id
    },
    "cli.director.chat:" + uuid()
  );
  expect(asked.status).toBe(201);
  await f.admin`UPDATE cli_grants SET expires_at=clock_timestamp()+interval '1.5 seconds' WHERE id=${g.grant_id}`;
  let pending: ReturnType<CliFixture["cli"]> | undefined;
  await f.admin.begin(async (tx) => {
    await tx`LOCK TABLE conversation_messages IN ACCESS EXCLUSIVE MODE`;
    pending = f.cli(g.secret, history);
    for (let i = 0; i < 140; i++) {
      const [row] =
        await tx`SELECT EXISTS(SELECT FROM pg_locks WHERE NOT granted AND relation='conversation_messages'::regclass AND pg_backend_pid()=ANY(pg_blocking_pids(pid))) AS held`;
      if (row?.["held"] === true) {
        await tx`SELECT pg_sleep_until(expires_at+interval '5 milliseconds') FROM cli_grants WHERE id=${g.grant_id}`;
        return;
      }
      await tx`SELECT pg_sleep(0.01)`;
    }
    throw new Error("未观测到历史读取等待");
  });
  if (!pending) throw new Error("缺乏历史读取");
  const result = await pending;
  expect(result).toMatchObject({ status: 401, body: { error_code: "cli.grant_invalid" } });
  expect(JSON.stringify(result.body)).not.toMatch(/钟楼|石阶|雁阵|messages|pending_turn/u);
}, 15000);
