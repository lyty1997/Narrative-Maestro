/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：用真实数据库和网页批准核对分次共享、跨设备与跨租户拒绝和同书查回。
 */

import { createHash } from "node:crypto";
import { afterAll, beforeAll, expect, it } from "vitest";
import { createUuidV7, CliSessionStatusSchema } from "@narrative-maestro/shared";
import { openCliFixture, type CliFixture } from "./cli-fixture.ts";
import { roles } from "./test-roles.ts";
import {
  entry,
  device,
  trusted,
  previewPath,
  originHeaders,
  grantKey,
  local
} from "./cli-session-fixture.ts";

let f: CliFixture;
beforeAll(async () => {
  f = await openCliFixture();
});
afterAll(async () => {
  await f.close();
});
it("工作台不依赖委托，只认同一设备和指纹的有效作者", async () => {
  const a = await f.author("网页归属");
  const d = await device(f, "Windows", entry("codex", "independent"));
  const key = "fixture-" + d.deviceId;
  const find = (id: string, fingerprint: string) => f.cliService.pairing.webOwner(id, fingerprint);
  expect(await find(d.deviceId, key)).toBeNull();
  const digest = createHash("sha256").update(a.token).digest("hex");
  await f.admin`SELECT public.cli_bind_device_account(${d.deviceId},${a.tenantId},${a.userId},${digest})`;
  expect(await find(d.deviceId, key)).toEqual({ tenantId: a.tenantId, userId: a.userId });
  expect(await find(createUuidV7(), key)).toBeNull();
  expect(await find(d.deviceId, key + "x")).toBeNull();
  const [acl] =
    await f.admin`SELECT has_function_privilege(${roles.app},'public.cli_web_owner(uuid,text)','EXECUTE') AS allowed`;
  expect(acl?.["allowed"]).toBe(false);
  await f.admin`UPDATE cli_devices SET disabled_at=now() WHERE id=${d.deviceId}`;
  expect(await find(d.deviceId, key)).toBeNull();
});

const headers = { ...originHeaders, "X-Maestro-Version": "3" };
it("同名书分租户，网页只可批准本设备归属，跨连接共用同一授权，撤权后拒绝", async () => {
  const a = await f.author("潮汐"),
    b = await f.author("潮汐");
  const p = entry("codex", "independent");
  const d = await device(f, "Windows", p),
    foreign = await device(f, "other", p);
  const send = (op: string, payload: object = {}) => trusted(f, d)({ ...p.frame(op, payload), v: 3 });
  const apply = { pair_code: p.code, mode: "independent" };
  expect((await send("pair.begin", apply)).status).toBe(401);
  const owner = createHash("sha256").update(a.token).digest("hex");
  const [bound] =
    await f.admin`SELECT public.cli_bind_device_account(${d.deviceId},${a.tenantId},${a.userId},${owner}) AS ok`;
  expect(bound?.["ok"]).toBe(true);
  expect((await send("pair.begin", { ...apply, assistant: "codex" })).status).toBe(400);
  expect((await send("pair.begin", apply)).status).toBe(201);
  expect((await send("context")).status).toBe(401);
  expect((await f.web(b, previewPath, { pair_code: p.code }, undefined, headers)).status).toBe(401);
  expect((await f.web(a, previewPath, { pair_code: p.code }, undefined, originHeaders)).status).toBe(401);
  const preview = await f.web(a, previewPath, { pair_code: p.code }, undefined, headers);
  expect(preview.body).toMatchObject({ data: { sharing: "device", mode: "independent" } });
  const grant = { ...p.grant, expected_grant_id: null };
  expect((await f.web(b, b.grants, grant, grantKey(), headers)).status).not.toBe(201);
  expect((await f.web(a, a.grants, grant, grantKey())).status).not.toBe(201);
  expect((await f.web(a, a.grants, grant, grantKey(), headers)).status).toBe(201);
  expect((await trusted(f, d)(p.frame("status"))).status).toBe(401);
  expect((await trusted(f, foreign)({ ...p.frame("status"), v: 3 })).status).toBe(401);
  expect((await local(f, { ...p.frame("status"), v: 3 })).status).toBe(400);
  const status = CliSessionStatusSchema.parse(((await send("status")).body as { data: unknown }).data);
  if (!("binding" in status) || status.scope !== "project") throw Error("未返回单书状态");
  expect(status.project_id).toBe(a.project);
  expect(status.binding).toMatchObject({ sharing: "device" });
  for (const label of [{ executor: "antigravity" }, { executor: "codex" }, {}]) {
    const operation_id = createUuidV7();
    const draft = { operation_id, kind: "discussion", basis_id: status.basis_id, text: "虚构意见", ...label };
    const written = await send("submit", draft);
    expect(written.status).toBe(201);
    expect((await send("receipt", { operation_id })).body).toMatchObject({
      data: { project_id: a.project, operation_id, ...label }
    });
    expect((await send("submit", { ...draft, text: "不同内容" })).status).toBe(409);
  }
  expect((await send("auth.logout", { operation_id: createUuidV7() })).status).toBe(200);
  expect((await send("status")).status).toBe(401);
});
