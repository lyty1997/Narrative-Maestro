/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：将隔离样书的时间线推进到续期前后，逐一核对材料、问答、交稿和已收原件。
 */

import { afterAll, beforeAll, expect, it } from "vitest";
import { z } from "zod";
import { createUuidV7 as uuid } from "@narrative-maestro/shared";
import { openCliFixture, type CliFixture } from "./cli-fixture.ts";
import { roles } from "./test-roles.ts";
import { book, issue, invalid, key, updated } from "./cli-activity-fixture.ts";

let f: CliFixture;
beforeAll(async () => {
  f = await openCliFixture();
});
afterAll(async () => {
  await f.close();
});

it("10:00 签发，10:50 网页操作，11:00 仍可交稿，11:50 起旧授权不能读写或续答", async () => {
  const a = await book(f),
    g = await issue(f, a);
  if (!("basis_id" in g.grant)) throw new Error("样书缺少授权依据");
  const basis_id = g.grant.basis_id;
  const scope =
    async () => f.admin`SELECT tenant_id,user_id,project_id,chapter_id,basis_id,question,materials,target,allowed,director_chat,history_message_ids
  FROM cli_grants WHERE id=${g.id}`;
  const start = await scope();
  const original = await f.cli(g.secret, "context");
  expect(original.status).toBe(200);
  const k = key();
  await g.shift(50);
  expect(await g.touch(k)).toMatchObject(updated(true));
  await g.shift(10);
  const timestamp = await g.state();
  const deadline = new Date(timestamp.deadline).toISOString();
  expect(await f.cli(g.secret)).toMatchObject({ status: 200, body: { data: { expires_at: deadline } } });
  expect(await f.web(a, g.grants)).toMatchObject({
    status: 200,
    body: { data: [{ state: "active", expires_at: deadline }] }
  });
  const data = z.object({ data: z.unknown() });
  expect(data.parse((await f.cli(g.secret, "context")).body)).toEqual(data.parse(original.body));
  const text = "潮水退了。  \r\n🌒";
  const sent = { basis_id, kind: "discussion", text, executor: "codex" };
  const op = uuid();
  const submit = (opId: string) => f.cli(g.secret, "contributions", sent, "cli.contribution.create:" + opId);
  const receipt = await submit(op);
  expect(receipt.status).toBe(201);
  const id = z.object({ data: z.object({ contribution_id: z.uuid() }) }).parse(receipt.body)
    .data.contribution_id;
  const history = "/api/v1/projects/" + a.project + "/cli-contributions/" + id;
  expect(await f.web(a, history)).toMatchObject({ status: 200, body: { data: { text, basis_id } } });
  const turnOp = uuid();
  const question = await f.cli(
    g.secret,
    "director/turns",
    { basis_id, expected_revision: 0, client_message_id: uuid(), content: "下一场雨何时来？" },
    "cli.director.chat:" + turnOp
  );
  expect(question.status).toBe(201);
  const turn = z.object({ data: z.object({ turn_id: z.uuid() }) }).parse(question.body).data.turn_id;
  expect((await f.cli(g.secret, "receipts/" + op)).status).toBe(200);
  expect(await g.state()).toEqual(timestamp);
  await g.shift(50);
  const stopped = await g.state();
  expect(stopped.live).toBe(false);
  for (const path of [
    "status",
    "projects",
    "context",
    "director/history",
    "receipts/" + op,
    "receipts/" + turnOp
  ]) {
    expect(await f.cli(g.secret, path)).toMatchObject(invalid);
  }
  expect(await submit(uuid())).toMatchObject(invalid);
  expect(await submit(op)).toMatchObject(invalid);
  expect(
    await f.cli(
      g.secret,
      "director/turns/" + turn + "/reply",
      { basis_id, expected_revision: 0, content: "迟到的回答", executor: "codex" },
      "cli.director.reply:" + uuid()
    )
  ).toMatchObject(invalid);
  expect(await g.touch()).toMatchObject(updated(false));
  expect(await g.touch(k)).toMatchObject(updated(true));
  expect(await g.state()).toEqual(stopped);
  expect(await scope()).toEqual(start);
  expect(await f.web(a, history)).toMatchObject({
    status: 200,
    body: { data: { text, basis_id, executor: "codex" } }
  });
  const [end] =
    await f.admin`SELECT (SELECT count(*)::int FROM cli_contributions WHERE grant_id=${g.id}) AS received,
  (SELECT count(*)::int FROM conversation_messages WHERE project_id=${a.project}) AS messages,
  (SELECT count(*)::int FROM llm_usage_events WHERE tenant_id=${a.tenantId}) AS usage,
  draft_revision,draft_content_temp FROM chapters WHERE id=${a.chapter}`;
  expect(end).toEqual({
    received: 1,
    messages: 0,
    usage: 0,
    draft_revision: 2,
    draft_content_temp: "只在原稿可见"
  });
});
it("已删除的作品不可续期，书目不能读出它，原登录结束后书目也失效", async () => {
  const a = await book(f),
    single = await issue(f, a),
    catalog = await issue(f, a, "catalog");
  const old = await single.state();
  await f.admin`UPDATE projects SET deleted_at=clock_timestamp() WHERE id=${a.project}`;
  // 单书失去有效归属。书目仍然有效，但只能给出空清单。
  await f.admin.begin(async (tx) => {
    await tx`SET LOCAL ROLE ${tx(roles.system)}`;
    for (const g of [single, catalog]) {
      const count = g === single ? 0 : 1;
      expect(await tx`SELECT count(*)::int AS count FROM cli_principal(${g.code})`).toMatchObject([
        { count }
      ]);
    }
  });
  expect(await single.touch()).toMatchObject(updated(false));
  expect(await single.state()).toEqual(old);
  expect(await f.cli(single.secret)).toMatchObject(invalid);
  expect(await f.cli(catalog.secret, "projects")).toMatchObject({ status: 200, body: { data: [] } });
  await f.logout(a.token);
  expect(await f.cli(catalog.secret)).toMatchObject(invalid);
});
