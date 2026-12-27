/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：从读稿到交回和网页回查，核对切换前后原稿、原轮、活动和回执互不继承。
 */

import { afterAll, beforeAll, expect, it } from "vitest";
import { CliGrantSchema, createUuidV7 as uuid, CLI_GRANT_ACTIVITY_PATH } from "@narrative-maestro/shared";
import { z } from "zod";
import { openCliFixture, type CliFixture } from "./cli-fixture.ts";
import { anotherLogin, book, key, updated, invalid } from "./cli-activity-fixture.ts";
import { entry, grantKey, local } from "./cli-session-fixture.ts";

let f: CliFixture;
beforeAll(async () => {
  f = await openCliFixture();
});
afterAll(async () => {
  await f.close();
});

it("已交建议和回答仍归原书。换手后旧委托的问答、旧回执和迟到写入不能交给新助手", async () => {
  const a = await book(f),
    b = await anotherLogin(f, a);
  const p = entry(),
    q = entry("antigravity");
  for (const i of [p, q]) expect((await local(f, i.begin)).status).toBe(201);
  const initial = {
    ...p.grant,
    director_chat: true,
    materials: [{ kind: "draft", id: a.chapter, revision: 2 }]
  };
  const oldKey = grantKey();
  const result = z.object({ data: CliGrantSchema });
  const grant = result.parse((await f.web(a, a.grants, initial, oldKey)).body).data;
  const basis_id = grant.basis_id;
  const oldId = grant.grant_id;
  expect((await local(f, p.frame("context"))).status).toBe(200);
  const submit = {
    operation_id: uuid(),
    basis_id,
    kind: "discussion",
    executor: "codex",
    text: "玻璃后的花"
  };
  expect((await local(f, p.frame("submit", submit))).status).toBe(201);
  const ask = async (expected_revision: number, content: string) => {
    const input = { basis_id, operation_id: uuid(), expected_revision, client_message_id: uuid(), content };
    const question = await local(f, p.frame("director.chat", input));
    expect(question.status).toBe(201);
    return z.object({ data: z.object({ turn_id: z.uuid() }) }).parse(question.body).data.turn_id;
  };
  const turn_id = await ask(0, "最初的伏笔");
  const answer = {
    operation_id: uuid(),
    turn_id,
    expected_revision: 0,
    basis_id,
    executor: "codex_subagent",
    content: "原来的回答"
  };
  expect((await local(f, p.frame("director.reply", answer))).status).toBe(201);
  const pending = await ask(2, "这个追问不共享");
  const late = {
    ...answer,
    operation_id: uuid(),
    turn_id: pending,
    expected_revision: 2,
    content: "迟到答复"
  };
  const next = { ...q.grant, director_chat: true, expected_grant_id: oldId };
  const detail = await f.web(b, b.grants + "/" + oldId, undefined, undefined, { "X-Maestro-Version": "2" });
  const created = await f.web(b, b.grants, next, grantKey());
  expect([detail.status, created.status]).toEqual([200, 201]);
  expect(detail.body).toMatchObject({
    data: { pending_turn: { turn_id: pending }, binding: { assistant: "codex" } }
  });
  const fresh = result.parse(created.body).data;
  expect(fresh.basis_id).not.toBe(basis_id);
  const oldReceipt = p.frame("receipt", { operation_id: submit.operation_id });
  for (const frame of [
    oldReceipt,
    p.frame("submit", submit),
    p.frame("submit", { ...submit, operation_id: uuid(), text: "迟到建议" }),
    p.frame("context"),
    p.frame("director.reply", late),
    p.frame("director.history")
  ])
    expect(await local(f, frame)).toMatchObject(invalid);
  for (const operation_id of [submit.operation_id, answer.operation_id]) {
    expect(await local(f, q.frame("receipt", { operation_id }))).toMatchObject({
      status: 404,
      body: { error_code: "cli.resource_not_found" }
    });
  }
  expect((await local(f, q.frame("director.history"))).body).toMatchObject({
    data: { messages: [], pending_turn: null, conversation_revision: 2 }
  });
  const foreign = await local(
    f,
    q.frame("director.reply", { ...late, executor: "antigravity", basis_id: fresh.basis_id })
  );
  expect(foreign.status).toBe(404);
  const observed = await local(f, q.frame("context"));
  expect(JSON.stringify(observed.body)).not.toContain("只在原稿可见");
  const newRound = await local(
    f,
    q.frame("director.chat", {
      basis_id: fresh.basis_id,
      operation_id: uuid(),
      client_message_id: uuid(),
      expected_revision: 2,
      content: "重新发问"
    })
  );
  expect(newRound.status).toBe(201);
  const receipt = await f.web(b, "/api/v1/projects/" + b.project + "/cli-contributions");
  expect(receipt.body).toMatchObject({ data: [{ operation_id: submit.operation_id, executor: "codex" }] });
  const before = async () => [
    ...(await f.admin`SELECT id,revoked_at::text,expires_at::text,last_author_activity_at::text FROM cli_grants WHERE project_id=${a.project} ORDER BY id`)
  ];
  const snapshot = await before();
  expect(
    await f.web(
      a,
      CLI_GRANT_ACTIVITY_PATH,
      { scope: "project", grant_id: oldId, project_id: a.project },
      key()
    )
  ).toMatchObject(updated(false));
  expect(result.parse((await f.web(a, a.grants, initial, oldKey)).body).data).toEqual(grant);
  expect(await before()).toEqual(snapshot);
  expect((await local(f, q.frame("status"))).body).toMatchObject({ data: { grant_id: fresh.grant_id } });
  const rows =
    await f.admin`SELECT grant_id,reply_operation_id FROM cli_director_turns WHERE project_id=${a.project} ORDER BY created_at,id`;
  expect([...rows]).toEqual([
    { grant_id: oldId, reply_operation_id: answer.operation_id },
    { grant_id: oldId, reply_operation_id: null },
    { grant_id: fresh.grant_id, reply_operation_id: null }
  ]);
});
