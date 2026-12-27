/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：联验隔离写作服务的同机倒序交稿、分书计时、续期和回读，真实客户端另验。
 */

import { afterAll, beforeAll, expect, it } from "vitest";
import { z } from "zod";
import {
  createUuidV7 as uuid,
  CliContributionReceiptSchema,
  CliContributionDetailSchema,
  CLI_GRANT_ACTIVITY_PATH,
  CliContextSchema
} from "@narrative-maestro/shared";
import { openCliFixture, type CliFixture } from "./cli-fixture.ts";
import { anotherLogin, updated, key } from "./cli-activity-fixture.ts";
import { invalid, result } from "./cli-renew-fixture.ts";
import { workspace, unchanged, type Workspace } from "./cli-collaboration-fixture.ts";

let f: CliFixture;
beforeAll(async () => {
  f = await openCliFixture();
});
afterAll(async () => {
  await f.close();
});

async function write({ A, B, send }: Workspace) {
  const rows = [
    { g: A, original: "只在原稿可见", kind: "draft", text: "他拆开那封信。  \r\n\r\n雪停了。🌒  \r\n" },
    { g: B, original: "样书乙的原稿", kind: "review_note", text: "门还锁着。\n\n这一段的回声从哪来？🦊  " }
  ];
  for (const { g, original } of rows) {
    const context = result(await send(g.p.frame("context")), CliContextSchema);
    expect(context.basis_id).toBe(g.grant.basis_id);
    expect(context.materials.length === 1 && context.materials[0]?.text === original).toBe(true);
  }
  const saved = [];
  for (const { g, kind, text } of rows.toReversed()) {
    const operation_id = uuid();
    const payload = { operation_id, basis_id: g.grant.basis_id, kind, text, executor: "antigravity" };
    const reply = await send(g.p.frame("submit", payload));
    expect(reply.status).toBe(201);
    const received = z.object({ data: CliContributionReceiptSchema }).parse(reply.body).data;
    expect(received).toMatchObject({
      project_id: g.who.project,
      chapter_id: g.who.chapter,
      operation_id,
      kind,
      basis_id: g.grant.basis_id,
      executor: "antigravity"
    });
    const read = g.p.frame("receipt", { operation_id });
    expect(result(await send(read), CliContributionReceiptSchema)).toEqual(received);
    const other = g === A ? B : A;
    expect((await send(other.p.frame("receipt", { operation_id }))).status).toBe(404);
    // 比对样书输入，避免在准备发送帧时已丢失空行或尾空格而回读仍自洽。
    saved.push({ g, received, read, payload, originalText: text });
  }
  return saved;
}

async function verifyPage(saved: Awaited<ReturnType<typeof write>>) {
  for (const { g, received, originalText } of saved) {
    const a = await anotherLogin(f, g.who);
    const path = "/api/v1/projects/" + a.project + "/cli-contributions";
    expect(result(await f.web(a, path), z.array(CliContributionReceiptSchema))).toEqual([received]);
    const detail = result(await f.web(a, path + "/" + received.contribution_id), CliContributionDetailSchema);
    expect(detail.text === originalText).toBe(true);
    expect(detail.operation_id).toBe(received.operation_id);
    expect(detail.basis_id).toBe(received.basis_id);
    expect(detail.executor).toBe("antigravity");
  }
}

async function reply({ B, send }: Workspace) {
  const basis_id = B.grant.basis_id;
  const q = await send(
    B.p.frame("director.chat", {
      basis_id,
      operation_id: uuid(),
      expected_revision: 0,
      client_message_id: uuid(),
      content: "是谁锁了门？"
    })
  );
  expect(q.status).toBe(201);
  const { turn_id } = z.object({ data: z.object({ turn_id: z.uuid() }) }).parse(q.body).data;
  const answer = await send(
    B.p.frame("director.reply", {
      basis_id,
      operation_id: uuid(),
      expected_revision: 0,
      turn_id,
      executor: "antigravity",
      content: "开头收钥匙的人。"
    })
  );
  expect(answer.status).toBe(201);
  expect((await send(B.p.frame("director.history"))).body).toMatchObject({
    data: { conversation_revision: 2 }
  });
}

async function stopped({ A, B, C, send }: Workspace, includeB = false) {
  for (const { p } of includeB ? [A, B, C] : [A, C]) {
    expect(await send(p.frame("status"))).toMatchObject(invalid);
    expect(await send(p.frame("status", { for_renewal: true }))).toMatchObject({
      status: 400,
      body: { error_code: "request.validation_failed" }
    });
    expect(await send(p.frame("project.search", { q: "同名" }))).toMatchObject(invalid);
    expect(await send(p.frame("context"))).toMatchObject(invalid);
  }
}

it.each([false, true])("单书按原截止结束，作者显式延长 %s，旧书目和提醒不可续期", async (extend) => {
  const scene = await workspace(f);
  const { A, B, C, check, send, state, shift } = scene;
  await unchanged(f, A.who);
  await shift(50);
  const before = await state();
  expect(await send(C.p.frame("project.search", { q: "同名书" }))).toMatchObject(invalid);
  const saved = await write(scene);
  await reply(scene);
  expect(await B.touch()).toMatchObject(updated(false));
  expect(await state()).toEqual(before);
  await shift(10);
  await stopped(scene);
  const live = await state();
  for (const { g, read } of saved) expect((await send(read)).status).toBe(g === B ? 200 : 401);
  expect((await send(B.p.frame("context"))).status).toBe(200);
  const grant_id = B.grant.grant_id;
  const obsolete = { status: 400, body: { error_code: "request.validation_failed" } };
  expect(await send(B.p.frame("renew.challenge", { operation_id: uuid(), grant_id }))).toMatchObject(
    obsolete
  );
  expect(await send(B.p.frame("renew.confirm", { operation_id: uuid(), grant_id }))).toMatchObject(obsolete);
  expect(await state()).toEqual(live);
  const current = await check(B.p);
  expect(current.expires_at).toBe(new Date(live.second.deadline).toISOString());
  if (extend) {
    const target = new Date(Date.parse(current.expires_at) + 3600000).toISOString();
    const body = { expected_expires_at: current.expires_at, expires_at: target };
    const apply = (k: string) => f.web(B.who, B.who.grants + "/" + grant_id + "/extend", body, k);
    const op = "cli.grant.extend:" + uuid();
    for (let i = 0; i < 2; i++)
      expect(await apply(op)).toMatchObject({
        status: 200,
        body: { data: { grant_id, expires_at: target } }
      });
    expect(await apply("cli.grant.extend:" + uuid())).toMatchObject({
      status: 409,
      body: { error_code: "cli.handoff_changed" }
    });
    expect((await check(B.p)).expires_at).toBe(target);
    expect(await A.state()).toEqual(live.first);
    expect(await C.state()).toEqual(live.catalog);
  }
  await shift(419);
  expect((await check(B.p)).grant_id).toBe(grant_id);
  await shift(1);
  if (extend) {
    expect((await check(B.p)).grant_id).toBe(grant_id);
    await shift(60);
  }
  await stopped(scene, true);
  for (const { g, payload, read } of saved) {
    expect(await send(read)).toMatchObject(invalid);
    expect(await send(g.p.frame("submit", payload))).toMatchObject(invalid);
    expect(await send(g.p.frame("submit", { ...payload, operation_id: uuid() }))).toMatchObject(invalid);
  }
  expect(await B.touch()).toMatchObject(updated(false));
  const nextPair = scene.open();
  expect((await send(nextPair.begin)).status).toBe(201);
  expect((await send(nextPair.frame("status"))).body).toMatchObject({ data: { state: "pending" } });
  await stopped(scene, true);
  await verifyPage(saved);
  await unchanged(f, A.who);
});

it("同一设备保持写作超过两小时，另一登录不能保活，原登录结束立即失效", async () => {
  const scene = await workspace(f);
  const { A, B, send, check, shift } = scene;
  for (const minutes of [45, 45, 35]) {
    await shift(minutes);
    expect(await B.touch()).toMatchObject(updated(false));
    expect((await check(B.p)).grant_id).toBe(B.grant.grant_id);
  }
  await stopped(scene);
  const before = await B.state();
  expect(before.advance).toBe(0);
  const other = await anotherLogin(f, B.who);
  expect(
    await f.web(
      other,
      CLI_GRANT_ACTIVITY_PATH,
      { scope: "project", project_id: B.who.project, grant_id: B.grant.grant_id },
      key()
    )
  ).toMatchObject(updated(false));
  expect(await B.state()).toEqual(before);
  expect((await send(B.p.frame("context"))).status).toBe(200);
  await f.logout(A.who.token);
  await stopped(scene, true);
  expect((await send(scene.open().begin)).status).toBe(201);
  await unchanged(f, A.who);
});
