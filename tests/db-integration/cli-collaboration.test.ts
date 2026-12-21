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
import { Challenge, denied, invalid, probe, receipt, result } from "./cli-renew-fixture.ts";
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
    expect(await send(p.frame("status", probe))).toMatchObject(invalid);
    expect(await send(p.frame("project.search", { q: "同名" }))).toMatchObject(invalid);
    expect(await send(p.frame("context"))).toMatchObject(invalid);
  }
}

it.each(["不确认", "测试签名"] as const)("同机三份委托只写乙，11:45 只余乙可提示，%s", async (decision) => {
  const scene = await workspace(f);
  const { A, B, C, check, send, state, shift, signer } = scene;
  await unchanged(f, A.who);
  await shift(50);
  const before = await state();
  expect((await send(C.p.frame("project.search", { q: "同名书" }))).status).toBe(200);
  expect((await check(C.p)).grant_id).toBe(C.grant.grant_id);
  const saved = await write(scene);
  await reply(scene);
  expect(await state()).toEqual(before);
  expect(await B.touch()).toMatchObject(updated(true));
  expect(await A.state()).toEqual(before.first);
  expect(await C.state()).toEqual(before.catalog);
  const next = await B.state();
  expect(next.full).toBe(true);
  expect(next.advance).toBeGreaterThanOrEqual(50 * 60);
  expect(next.advance).toBeLessThan(51 * 60);
  // 11:00。只剩乙，同一入口的另外两份权限到期。回执和继续读稿都不是作者活动。
  await shift(10);
  await stopped(scene);
  const live = await B.state();
  for (const { g, read } of saved) expect((await send(read)).status).toBe(g === B ? 200 : 401);
  expect((await send(B.p.frame("context"))).status).toBe(200);
  const grant_id = B.grant.grant_id;
  expect(await send(B.p.frame("renew.challenge", { operation_id: uuid(), grant_id }))).toMatchObject(denied);
  expect(await B.state()).toEqual(live);
  await shift(45);
  const due = await state();
  await stopped(scene);
  const visible = await check(B.p);
  expect(visible.grant_id).toBe(grant_id);
  expect(visible.expires_at).toBe(new Date((await B.state()).deadline).toISOString());
  expect(await state()).toEqual(due);

  if (decision === "测试签名") {
    await shift(1);
    const prior = await state();
    const operation_id = uuid();
    const challenge = result(await send(B.p.frame("renew.challenge", { operation_id, grant_id })), Challenge);
    expect(await state()).toEqual(prior);
    const payload = {
      operation_id,
      grant_id,
      challenge_id: challenge.challenge_id,
      signature: signer.sign(challenge.challenge)
    };
    const confirm = B.p.frame("renew.confirm", payload);
    expect(await send(A.p.frame("renew.confirm", payload))).toMatchObject(invalid);
    const updatedAt = result(await send(confirm), receipt);
    const confirmed = await B.state();
    expect(confirmed.full).toBe(true);
    expect(confirmed.advance).toBeGreaterThanOrEqual(106 * 60);
    expect(confirmed.advance).toBeLessThan(107 * 60);
    expect(updatedAt.expires_at).toBe(new Date(confirmed.deadline).toISOString());
    expect(result(await send(confirm), receipt)).toEqual(updatedAt);
    expect(await B.state()).toEqual(confirmed);
    expect(await A.state()).toEqual(prior.first);
    expect(await C.state()).toEqual(prior.catalog);
    await shift(59);
    expect((await check(B.p)).grant_id).toBe(grant_id);
    await shift(1);
    expect(await send(confirm)).toMatchObject(invalid);
  } else {
    await shift(4);
    expect((await check(B.p)).grant_id).toBe(grant_id);
    await shift(1);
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
    expect(await B.touch()).toMatchObject(updated(true));
    expect((await check(B.p)).grant_id).toBe(B.grant.grant_id);
  }
  await stopped(scene);
  const before = await B.state();
  expect(before.advance).toBeGreaterThanOrEqual(125 * 60);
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
