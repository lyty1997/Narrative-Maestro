/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：验证旧网页与新网页从不同登录交接同一本书时各自能看到的最终结果。
 */

import { afterAll, beforeAll, expect, it } from "vitest";
import { CliGrantSchema, createUuidV7 } from "@narrative-maestro/shared";
import { z } from "zod";
import { openCliFixture, pairing, type CliFixture } from "./cli-fixture.ts";
import { anotherLogin } from "./cli-activity-fixture.ts";
import { entry, grantKey, local } from "./cli-session-fixture.ts";

let f: CliFixture;
beforeAll(async () => {
  f = await openCliFixture();
});
afterAll(async () => {
  await f.close();
});

const grant = z.object({ data: CliGrantSchema });
const v2 = { "X-Maestro-Version": "2" };

it("不同登录中的旧网页不能静默换人，已核对的网页才能交接", async () => {
  const a = await f.author(),
    b = await anotherLogin(f, a);
  const first = pairing(),
    second = pairing(),
    next = entry("antigravity");
  const body = { pair_code: first.code, question: "先读", allow: [], materials: [] };
  const key = grantKey();
  const issued = await f.web(a, a.grants, body, key);
  const id = grant.parse(issued.body).data.grant_id;
  const omitted = await f.web(b, b.grants, { ...body, pair_code: second.code }, grantKey());
  const list = await f.web(b, b.grants, undefined, undefined, v2);
  const detail = await f.web(b, b.grants + "/" + id, undefined, undefined, v2);
  const began = await local(f, next.begin);
  const checked = { ...next.grant, expected_grant_id: id };
  expect((await f.web(b, b.grants, checked, grantKey(), { "X-CSRF-Token": "" })).status).toBe(403);
  expect((await f.web(b, b.grants, { ...checked, expected_grant_id: "" }, grantKey())).status).toBe(400);
  expect(
    (
      await f.web(
        b,
        "/api/v1/cli-catalog-grants",
        {
          pair_code: next.code,
          session_id: next.identity.session_id,
          project_ids: [b.project],
          expected_grant_id: id
        },
        "cli.catalog.authorize:" + createUuidV7()
      )
    ).status
  ).toBe(400);
  const stale = await f.web(b, b.grants, { ...next.grant, expected_grant_id: null }, grantKey());
  const replace = await f.web(b, b.grants, { ...next.grant, expected_grant_id: id }, grantKey());
  const replay = await f.web(a, a.grants, body, key);
  const original = await f.cli(first.secret),
    other = await f.cli(second.secret),
    active = await local(f, next.frame("status"));
  expect([
    issued.status,
    omitted.status,
    list.status,
    detail.status,
    began.status,
    stale.status,
    replace.status,
    replay.status,
    original.status,
    other.status,
    active.status
  ]).toEqual([201, 409, 200, 200, 201, 409, 201, 201, 401, 401, 200]);
  for (const result of [omitted, stale])
    expect(result.body).toMatchObject({ error_code: "cli.handoff_changed", params: {} });
  expect(list.body).toMatchObject({
    meta: { active_grant_id: id },
    data: [{ grant_id: id, binding: null, state: "active" }]
  });
  expect(detail.body).toMatchObject({ data: { grant_id: id, binding: null } });
  expect(detail.cache).toBe("no-store");
  const created = grant.parse(replace.body).data;
  expect(created.basis_id).not.toBe(grant.parse(issued.body).data.basis_id);
  expect(grant.parse(replay.body).data).toEqual(grant.parse(issued.body).data);
  expect(active.body).toMatchObject({ data: { state: "active", grant_id: created.grant_id } });
  const final = await f.web(b, b.grants, undefined, undefined, v2);
  expect(final.body).toMatchObject({
    meta: { active_grant_id: created.grant_id },
    data: [
      { grant_id: created.grant_id, state: "active", binding: { assistant: "antigravity" } },
      { grant_id: id, state: "revoked", binding: null }
    ]
  });
  expect((await f.web(b, b.grants, { ...body, expected_grant_id: createUuidV7() }, key)).body).toMatchObject({
    error_code: "request.idempotency_conflict"
  });
});
