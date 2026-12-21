/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：使用两个受信设备和同名样书，在真实事务中交错读稿、倒序交回及验证原委托。
 */

import { afterAll, beforeAll, expect, it } from "vitest";
import { z } from "zod";
import {
  createUuidV7 as uuid,
  CliGrantSchema,
  CliContextSchema,
  CliContributionReceiptSchema,
  CliBoundGrantSchema
} from "@narrative-maestro/shared";
import { openCliFixture, type CliAuthor, type CliFixture } from "./cli-fixture.ts";
import {
  entry,
  local,
  previewPath,
  originHeaders,
  grantKey,
  device,
  trusted,
  type Entry
} from "./cli-session-fixture.ts";

let f: CliFixture;
beforeAll(async () => {
  f = await openCliFixture();
});
afterAll(async () => {
  await f.close();
});

const version = { "X-Maestro-Version": "2" };
async function show(a: CliAuthor, p: Entry) {
  return f.web(a, previewPath, { pair_code: p.code }, undefined, originHeaders);
}
async function twin(a: CliAuthor): Promise<CliAuthor> {
  const project = uuid(),
    volume = uuid(),
    chapter = uuid();
  await f.admin`INSERT INTO projects(id,tenant_id,title,template_id,git_repo_path) VALUES(${project},${a.tenantId},'同名书·续','xuanhuan',${project})`;
  await f.admin`INSERT INTO volumes(id,tenant_id,project_id,volume_number,title,chapter_range) VALUES (${volume},${a.tenantId},${project},1,'第一卷','[1,10)')`;
  await f.admin`INSERT INTO chapters(id,tenant_id,project_id,volume_id,chapter_number,title,draft_content_temp,draft_session_id,draft_updated_at,draft_revision)
   VALUES(${chapter},${a.tenantId},${project},${volume},1,'回声','样书乙的原稿',${uuid()},now(),2)`;
  return { ...a, project, chapter, grants: "/api/v1/projects/" + project + "/cli-grants" };
}
async function approve(a: CliAuthor, p: Entry, chat = false) {
  const result = await f.web(
    a,
    a.grants,
    {
      ...p.grant,
      chapter_id: a.chapter,
      materials: [{ kind: "draft", id: a.chapter, revision: 2 }],
      allow: ["draft", "discussion", "review_note"],
      director_chat: chat
    },
    grantKey()
  );
  expect(result.status).toBe(201);
  return z.object({ data: CliGrantSchema }).parse(result.body).data;
}
const page = z.object({ data: z.array(CliBoundGrantSchema) });
const receipt = z.object({ data: CliContributionReceiptSchema });
const ack = z.object({ data: z.object({ turn_id: z.uuid() }) });

it.each([
  ["codex", "同名跨作者"],
  ["antigravity", "同名跨作者"],
  ["codex", "同作者两书"],
  ["antigravity", "同作者两书"],
  ["codex", "同机同入口"]
] as const)("交错操作，另一窗口为 %s，%s，原稿和倒序交回各归原书", async (assistant, scenario) => {
  const a = await f.author("同名书"),
    b = scenario === "同名跨作者" ? await f.author("同名书") : await twin(a);
  // 一个租户内有效书名唯一。跨作者用完全相同的标题，同一作者另验两本标题相近的书。
  if (scenario === "同名跨作者")
    await f.admin`UPDATE chapters SET draft_content_temp='样书乙的原稿' WHERE id=${b.chapter}`;
  const same = scenario === "同机同入口";
  const p = entry("codex"),
    q = same ? entry("codex", "foreground", p.registration.entry_id) : entry(assistant, "independent");
  const rightName = same ? "写作机甲" : "写作机乙";
  const d1 = await device(f, "写作机甲", p),
    d2 = same ? d1 : await device(f, rightName, q);
  const left = trusted(f, d1),
    right = trusted(f, d2);
  expect((await left(p.begin)).status).toBe(201);
  expect((await right(q.begin)).status).toBe(201);
  expect((await left(p.frame("status"))).body).toMatchObject({ data: { state: "pending" } });
  for (const [book, pair, name] of [
    [b, q, rightName],
    [a, p, "写作机甲"]
  ] as const) {
    const preview = await show(book, pair);
    expect(preview.status).toBe(200);
    expect(preview.body).toMatchObject({
      data: {
        device_name: name,
        assistant: pair.registration.assistant,
        session_id: pair.identity.session_id
      }
    });
    expect((await f.web(book, book.grants)).body).toMatchObject({ data: [] });
  }
  const ga = await approve(a, p),
    gb = await approve(b, q);
  const rows = [
    { a, p, send: left, g: ga, other: gb, name: "写作机甲", text: "只在原稿可见", op: uuid() },
    { a: b, p: q, send: right, g: gb, other: ga, name: rightName, text: "样书乙的原稿", op: uuid() }
  ];
  for (const row of rows) {
    const { a, p, send, g, other } = row;
    const status = await send(p.frame("status"));
    const binding = {
      assistant: p.registration.assistant,
      session_id: p.identity.session_id,
      device_name: row.name,
      mode: p.registration.mode
    };
    expect(status.body).toMatchObject({
      data: { binding, grant_id: g.grant_id, project_id: a.project, basis_id: g.basis_id }
    });
    const old = await f.web(a, a.grants);
    expect(JSON.stringify(old.body).includes("binding")).toBe(false);
    const list = page.parse((await f.web(a, a.grants, undefined, undefined, version)).body).data;
    expect(list).toMatchObject([{ binding, grant_id: g.grant_id }]);
    expect((await send(p.frame("project.search", { q: "同名" }))).body).toMatchObject({
      data: [{ project_id: a.project }]
    });
    expect((await send(p.frame("project.show", { project_id: other.project_id }))).status).toBe(404);
    const context = await send(p.frame("context"));
    expect(context.status).toBe(200);
    const original = z.object({ data: CliContextSchema }).parse(context.body).data;
    expect(
      original.materials.length === 1 &&
        original.materials[0]?.text === row.text &&
        original.basis_id === g.basis_id
    ).toBe(true);
    expect(
      (
        await send(
          p.frame("submit", {
            basis_id: other.basis_id,
            executor: p.registration.assistant,
            kind: "draft",
            operation_id: uuid(),
            text: "越界"
          })
        )
      ).status
    ).toBe(409);
  }
  for (const { a, p, g, send, op } of rows.toReversed()) {
    const write = p.frame("submit", {
      operation_id: op,
      basis_id: g.basis_id,
      kind: "draft",
      text: "尾行 🌱  \r\n\r\n",
      executor: p.registration.assistant
    });
    const reply = await send(write);
    expect(reply.status).toBe(201);
    expect(receipt.parse(reply.body).data).toMatchObject({
      operation_id: op,
      project_id: a.project,
      chapter_id: a.chapter,
      basis_id: g.basis_id,
      executor: p.registration.assistant
    });
    expect(receipt.parse((await send(write)).body)).toEqual(receipt.parse(reply.body));
    expect(receipt.parse((await send(p.frame("receipt", { operation_id: op }))).body)).toEqual(
      receipt.parse(reply.body)
    );
    const off = await send(p.frame("submit", { ...write.payload, executor: "external_agent" }));
    expect(off.body).toMatchObject({ error_code: "request.idempotency_conflict" });
    expect((await show(a, p)).status).toBe(401);
    expect((await send(p.frame("status"))).body).toMatchObject({ data: { expires_at: g.expires_at } });
    const saved =
      await f.admin`SELECT id FROM cli_contributions WHERE project_id=${a.project} AND grant_id=${g.grant_id} AND operation_id=${op}`;
    expect(saved.length).toBe(1);
  }
  for (const [one, two] of [
    [rows[0], rows[1]],
    [rows[1], rows[0]]
  ] as const) {
    if (!one || !two) throw new Error("缺少同名样书");
    expect((await one.send(one.p.frame("receipt", { operation_id: two.op }))).status).toBe(404);
    expect(
      (await one.send({ ...one.p.frame("context"), session_id: two.p.identity.session_id })).status
    ).toBe(401);
    if (!same) expect((await one.send(two.p.frame("context"))).status).toBe(401);
  }
});

it("仅有公开码、设备、别处的证明、非原入口或旧路由都不能取得授权", async () => {
  const a = await f.author(),
    p = entry(),
    q = entry();
  const d = await device(f, "甲", p, q),
    second = await device(f, "乙", p);
  const send = trusted(f, d),
    other = trusted(f, second);
  expect((await send(p.begin)).status).toBe(201);
  const wrong = trusted(f, { ...d, entries: d.entries.slice(1) });
  expect((await wrong(p.begin)).status).toBe(401);
  expect((await other(p.begin)).status).toBe(401);
  expect(
    (await send({ ...p.begin, payload: { ...p.registration, entry_id: q.registration.entry_id } })).status
  ).toBe(401);
  expect((await send({ ...p.begin, payload: { ...p.registration, mode: "independent" } })).status).toBe(401);
  const g = await approve(a, p);
  const read = p.frame("context");
  for (const r of [
    await wrong(read),
    await other(read),
    await local(f, read),
    await send({ ...read, proof: p.code }),
    await send({ ...read, proof: q.identity.proof }),
    await send({ ...read, session_id: q.identity.session_id }),
    await f.cli(p.identity.proof),
    await f.cli(p.code)
  ]) {
    expect(r.status).toBe(401);
    expect(r.body).toMatchObject({ error_code: "cli.grant_invalid" });
  }
  for (const field of ["entry_id", "device_id", "grant_id", "assistant", "proof", "op"]) {
    expect((await send({ ...read, payload: { [field]: uuid() } })).status).toBe(400);
  }
  expect((await f.admin`SELECT * FROM cli_principal(${p.code})`).length).toBe(0);
  await expect(f.cliService.context(p.code)).rejects.toMatchObject({ code: "cli.grant_invalid" });
  expect((await send(read)).status).toBe(200);
  await f.admin`UPDATE cli_devices SET disabled_at=clock_timestamp() WHERE id=${d.deviceId}`;
  expect((await send(read)).status).toBe(401);
  expect((await send(q.begin)).status).toBe(401);
  expect((await f.web(a, a.grants, undefined, undefined, version)).body).toMatchObject({
    data: [{ state: "revoked", grant_id: g.grant_id }]
  });
});

it("同一 Codex 委托逐轮声明，旧回执不改签，撤权优先于重放", async () => {
  const a = await f.author(),
    p = entry("codex");
  const send = trusted(f, await device(f, "甲", p));
  expect((await send(p.begin)).status).toBe(201);
  await f.admin`INSERT INTO conversations(id,tenant_id,project_id) VALUES(${uuid()},${a.tenantId},${a.project})`;
  const grant = await approve(a, p, true);
  const basis_id = grant.basis_id;
  const history: string[] = [];
  for (const executor of ["codex_subagent", "codex"]) {
    const expected_revision = history.length * 2;
    const ask = {
      operation_id: uuid(),
      client_message_id: uuid(),
      expected_revision,
      basis_id,
      content: "确认问题"
    };
    const turn = await send(p.frame("director.chat", ask));
    expect(turn.status).toBe(201);
    const turn_id = ack.parse(turn.body).data.turn_id;
    const operation_id = uuid();
    const reply = { turn_id, expected_revision, basis_id, content: "回答", operation_id, executor };
    const mismatch = await send(
      p.frame("director.reply", { ...reply, executor: "antigravity", operation_id: uuid() })
    );
    expect(mismatch.status).toBe(400);
    expect((await send(p.frame("director.reply", reply))).status).toBe(201);
    history.push(operation_id);
    const changed = await send(p.frame("director.reply", { ...reply, executor: "claude_code" }));
    expect(changed.status).toBe(409);
    expect(changed.body).toMatchObject({ error_code: "request.idempotency_conflict" });
  }
  const original = p.frame("receipt", { operation_id: history[0] });
  expect((await send(original)).body).toMatchObject({ data: { executor: "codex_subagent" } });
  expect((await send(p.frame("director.history"))).body).toMatchObject({
    data: { conversation_revision: 4 }
  });
  const action = { operation_id: uuid(), basis_id, kind: "discussion", text: "示例" };
  for (const executor of [undefined, "external_agent", "codex_subagent"]) {
    expect((await send(p.frame("submit", { ...action, operation_id: uuid(), executor }))).status).toBe(400);
  }
  const write = p.frame("submit", { ...action, executor: "codex" });
  expect((await send(write)).status).toBe(201);
  expect(
    (await f.web(a, a.grants + "/" + grant.grant_id + "/revoke", {}, "cli.grant.revoke:" + uuid())).status
  ).toBe(200);
  for (const input of [
    original,
    write,
    p.frame("submit", { ...action, executor: "claude_code" }),
    p.frame("context")
  ]) {
    expect((await send(input)).status).toBe(401);
  }
});

it("已经失配的助手声明不应申请主会话租约，也不能被正在进行中的其他答复掩盖", async () => {
  const a = await f.author(),
    p = entry(),
    main = uuid();
  const send = trusted(f, await device(f, "本次入口", p));
  expect((await send(p.begin)).status).toBe(201);
  await f.admin`INSERT INTO conversations(id,tenant_id,project_id) VALUES(${main},${a.tenantId},${a.project})`;
  const { basis_id } = await approve(a, p, true);
  const request = { basis_id, expected_revision: 0, content: "请回答。" };
  const question = await send(
    p.frame("director.chat", { ...request, operation_id: uuid(), client_message_id: uuid() })
  );
  const reply = {
    ...request,
    turn_id: ack.parse(question.body).data.turn_id,
    executor: "codex",
    operation_id: uuid()
  };
  const other = await f.leaseService.acquire(a.tenantId, main);
  if (!other.acquired) throw new Error("隔离样书不应有其他写者");
  try {
    const wrong = { ...reply, operation_id: uuid(), executor: "antigravity" };
    expect(await send(p.frame("director.reply", wrong))).toMatchObject({
      status: 400,
      body: { error_code: "request.validation_failed" }
    });
    expect(await send(p.frame("director.reply", reply))).toMatchObject({
      status: 409,
      body: { error_code: "director.turn_in_progress" }
    });
  } finally {
    await f.leaseService.release(other.lease);
  }
  expect((await send(p.frame("director.reply", reply))).status).toBe(201);
  expect(await send(p.frame("director.reply", { ...reply, executor: "antigravity" }))).toMatchObject({
    status: 409,
    body: { error_code: "request.idempotency_conflict" }
  });
});
