/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：在同一受信测试入口绑定书目和两个单书委托，平移隔离样书时间并核对原稿与用量。
 */

import { expect } from "vitest";
import { z } from "zod";
import {
  createUuidV7 as uuid,
  CliCatalogGrantSchema,
  CliProjectSchema,
  CliRenewActiveSchema,
  CLI_GRANT_ACTIVITY_PATH,
  type CliGrant
} from "@narrative-maestro/shared";
import type { CliAuthor, CliFixture } from "./cli-fixture.ts";
import { twin, approve } from "./cli-device-books.ts";
import { entry, catalogKey, grantKey, device, trusted, type Entry } from "./cli-session-fixture.ts";
import { key } from "./cli-activity-fixture.ts";
import { testSigner, probe, denied, grantClock, result } from "./cli-renew-fixture.ts";

export async function workspace(f: CliFixture) {
  // 同租户的有效标题唯一。另一作者有完全同名的书，本作者用同一关键词找两本近名的书。
  const other = await f.author("同名书"),
    a = await f.author("同名书"),
    b = await twin(f, a);
  await f.admin`INSERT INTO conversations(id,tenant_id,project_id) VALUES(${uuid()},${b.tenantId},${b.project})`;
  const catalog = entry("antigravity", "independent");
  const open = () => entry("antigravity", "independent", catalog.registration.entry_id);
  const channel = await device(f, "隔离联验", catalog);
  const signer = testSigner();
  await f.admin`UPDATE cli_devices SET hello_public_key=${signer.publicKey} WHERE id=${channel.deviceId}`;
  const send = trusted(f, channel);
  expect((await send(catalog.begin)).status).toBe(201);
  const path = "/api/v1/cli-catalog-grants";
  const request = { session_id: catalog.identity.session_id, pair_code: catalog.code };
  const mixed = await f.web(a, path, { ...request, project_ids: [a.project, other.project] }, catalogKey());
  expect(mixed.status).toBe(404);
  const answer = await f.web(a, path, { ...request, project_ids: [a.project, b.project] }, catalogKey());
  expect(answer.status).toBe(201);
  const list = z.object({ data: CliCatalogGrantSchema }).parse(answer.body).data;

  const search = await send(catalog.frame("project.search", { q: "同名书" }));
  const hits = result(search, z.array(CliProjectSchema));
  expect(hits.map((x) => x.project_id).sort()).toEqual([a.project, b.project].sort());
  expect((await send(catalog.frame("project.show", { project_id: other.project }))).status).toBe(404);
  expect(await send(catalog.frame("context"))).toMatchObject(denied);
  // 原书目委托不可直接变成单书，必须分别换码。
  expect(await f.web(a, a.grants, catalog.grant, grantKey())).toMatchObject({
    status: 409,
    body: { error_code: "cli.pair_used" }
  });
  const left = open(),
    right = open();
  expect((await send(left.begin)).status).toBe(201);
  expect((await send(right.begin)).status).toBe(201);
  const ga = await approve(f, a, left),
    gb = await approve(f, b, right, true);
  expect(new Set([list.grant_id, ga.grant_id, gb.grant_id]).size).toBe(3);
  const book = (who: CliAuthor, p: Entry, grant: CliGrant) => ({
    who,
    p,
    grant,
    ...grantClock(f, "project", grant.grant_id),
    touch: () =>
      f.web(
        who,
        CLI_GRANT_ACTIVITY_PATH,
        { scope: "project", project_id: who.project, grant_id: grant.grant_id },
        key()
      )
  });
  const A = book(a, left, ga),
    B = book(b, right, gb),
    C = { p: catalog, grant: list, ...grantClock(f, "catalog", list.grant_id) };
  const all = [A, B, C];
  const check = async (p: Entry) => result(await send(p.frame("status", probe)), CliRenewActiveSchema);
  for (const g of all) {
    const visible = await check(g.p);
    expect(visible).toMatchObject({
      grant_id: g.grant.grant_id,
      expires_at: g.grant.expires_at,
      binding: {
        session_id: g.p.identity.session_id,
        mode: "independent",
        assistant: "antigravity",
        device_name: "隔离联验"
      }
    });
  }
  // 只移动本次三份隔离授权，实际判定始终由服务端取时。只在没有在途挑战时移动时点。
  const shift = async (minutes: number) => {
    for (const g of all) await g.shift(minutes);
  };
  const state = async () => ({ first: await A.state(), second: await B.state(), catalog: await C.state() });
  return { A, B, C, check, open, shift, state, send, signer };
}
export type Workspace = Awaited<ReturnType<typeof workspace>>;

export async function unchanged(f: CliFixture, a: CliAuthor) {
  const [summary] = await f.admin`SELECT
    (SELECT count(*)::int FROM llm_usage_events WHERE tenant_id=${a.tenantId}) AS usage,
    (SELECT count(*)::int FROM quota_monthly_buckets WHERE tenant_id=${a.tenantId}) AS buckets`;
  expect(summary).toEqual({ usage: 0, buckets: 0 });
  // 用布尔判断，不把正文放进测试失败日志。
  const chapters =
    await f.admin`SELECT id,draft_revision,draft_content_temp FROM chapters WHERE tenant_id=${a.tenantId}`;
  expect(chapters.length).toBe(2);
  for (const chapter of chapters) {
    expect(chapter["draft_revision"]).toBe(2);
    expect(
      chapter["draft_content_temp"] === (chapter["id"] === a.chapter ? "只在原稿可见" : "样书乙的原稿")
    ).toBe(true);
  }
}
