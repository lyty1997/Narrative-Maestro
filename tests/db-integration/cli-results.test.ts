/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：验证作者历史与一次性协作授权相互独立，列表筛选及原件变化可核对。
 */

import { afterAll, beforeAll, describe, it, expect } from "vitest";
import { z } from "zod";
import {
  CliContributionReceiptSchema,
  CliGrantSchema,
  createUuidV7,
  type CliKind
} from "@narrative-maestro/shared";
import { revokeSingle, openCliFixture, pairing, type CliAuthor, type CliFixture } from "./cli-fixture.ts";

let f: CliFixture;
beforeAll(async () => {
  f = await openCliFixture();
});
afterAll(async () => {
  await f.close();
});
const path = (a: CliAuthor) => "/api/v1/projects/" + a.project + "/cli-contributions";
const question = "作者的问题\r\n  ";
const text = "<script>throw 1</script>不要改写我。🌊\r\n第二行\n  ";
const page = z.object({
  data: z.array(CliContributionReceiptSchema),
  page: z.object({ next_cursor: z.string().nullable() })
});
const types: CliKind[] = ["discussion", "review_note", "draft"];
async function authorized(a: CliAuthor) {
  const p = pairing();
  const materials = [{ kind: "draft", id: a.chapter, revision: 2 }];
  const created = await f.web(
    a,
    a.grants,
    { question, materials, pair_code: p.code, chapter_id: a.chapter, allow: types },
    "cli.grant.create:" + createUuidV7()
  );
  expect(created.status).toBe(201);
  const { data } = z.object({ data: CliGrantSchema }).parse(created.body);
  return {
    materials,
    grant: data.grant_id,
    secret: p.secret,
    async submit(kind: CliKind, id = createUuidV7()) {
      const result = await f.cli(
        p.secret,
        "contributions",
        { basis_id: data.basis_id, kind, text },
        "cli.contribution.create:" + id
      );
      expect(result.status).toBe(201);
      return z.object({ data: CliContributionReceiptSchema }).parse(result.body).data;
    }
  };
}
describe("#407 本人的外部助手历史", () => {
  it("交稿后撤销授权，仍能按章和操作号查看三类原文。换稿、删除原件与切换同名作品", async () => {
    const a = await f.author(),
      b = await f.author(),
      p = await authorized(a),
      q = await authorized(b);
    const entries = [];
    for (const kind of types) entries.push(await p.submit(kind));
    const first = entries[0];
    if (!first) throw new Error("缺少结果");
    const twin = await q.submit("draft", first.operation_id);
    const root = path(a),
      details = root + "/" + first.contribution_id;
    expect(
      (await f.web(a, a.grants + "/" + p.grant + "/revoke", {}, "cli.grant.revoke:" + createUuidV7())).status
    ).toBe(200);
    expect((await f.cli(p.secret, "receipts/" + first.operation_id)).status).toBe(401);
    const all = await f.web(a, root + "?chapter_id=" + a.chapter);
    expect(all.status).toBe(200);
    expect(all.cache).toBe("no-store");
    expect(page.parse(all.body).data).toEqual(entries.toReversed());
    expect(JSON.stringify(all.body)).not.toMatch(
      /作者的问题|不要改写我|只在原稿可见|grant_id|session_digest|pair_code/u
    );
    for (const receipt of entries) {
      const filtered = await f.web(a, root + "?operation_id=" + receipt.operation_id.toUpperCase());
      expect(page.parse(filtered.body).data).toEqual([receipt]);
      const view = await f.web(a, root + "/" + receipt.contribution_id);
      expect(view.cache).toBe("no-store");
      expect(view.body).toMatchObject({
        data: { ...receipt, question, text, materials: p.materials, stale: false }
      });
      expect(JSON.stringify(view.body)).not.toMatch(
        /只在原稿可见|grant_id|session_digest|pair_code|approved|review_report_id/u
      );
    }
    expect(page.parse((await f.web(b, path(b) + "?operation_id=" + first.operation_id)).body).data).toEqual([
      twin
    ]);
    for (const [actor, target] of [
      [b, root],
      [b, details],
      [a, root + "/" + twin.contribution_id],
      [a, root + "/" + createUuidV7()],
      [a, path(b) + "/" + first.contribution_id]
    ] as const) {
      const blocked = await f.web(actor, target);
      expect(blocked).toMatchObject({ status: 404, body: { error_code: "cli.resource_not_found" } });
      expect(JSON.stringify(blocked.body)).not.toMatch(/作者的问题|不要改写我|只在原稿可见/u);
    }
    await f.admin`UPDATE chapters SET draft_content_temp='后来的版本',draft_revision=3 WHERE id=${a.chapter}`;
    expect((await f.web(a, details)).body).toMatchObject({
      data: { text, question, stale: true, materials: p.materials }
    });
    await f.admin`UPDATE chapters SET deleted_at=now() WHERE id=${a.chapter}`;
    expect((await f.web(a, details)).body).toMatchObject({ data: { text, stale: true } });
    expect(await f.admin`SELECT id FROM llm_usage_events WHERE tenant_id=${a.tenantId}`).toHaveLength(0);
    await f.admin`UPDATE projects SET deleted_at=now() WHERE id=${a.project}`;
    for (const endpoint of [root, details]) expect((await f.web(a, endpoint)).status).toBe(404);
  });
  it("授权列表也按真实时刻而非发号顺序翻页，两类列表的游标不可混用", async () => {
    const a = await f.author();
    const p = await authorized(a);
    await p.submit("draft");
    await revokeSingle(f, a, p.grant);
    const q = await authorized(a);
    await q.submit("draft");
    const [latest, earlier] = [p.grant, q.grant].sort();
    if (!latest || !earlier) throw new Error("授权样本不足");
    await f.admin`UPDATE cli_grants SET created_at=CASE WHEN id=${latest} THEN
        '2026-01-01T00:00:00.000456Z'::timestamptz ELSE '2026-01-01T00:00:00.000123Z'::timestamptz END,
        last_author_activity_at='2026-01-01T00:00:01Z',
        expires_at='2026-01-01T00:30:00Z' WHERE project_id=${a.project}`;
    const grantPage = page.extend({ data: z.array(CliGrantSchema) });
    const head = grantPage.parse((await f.web(a, a.grants + "?limit=1")).body);
    expect(head.data.map((g) => g.grant_id)).toEqual([latest]);
    const cursor = head.page.next_cursor;
    const historyCursor = page.parse((await f.web(a, path(a) + "?limit=1")).body).page.next_cursor;
    if (!cursor || !historyCursor) throw new Error("缺少游标");
    const second = grantPage.parse((await f.web(a, a.grants + "?limit=1&cursor=" + cursor)).body);
    expect(second.data.map((g) => g.grant_id)).toEqual([earlier]);
    expect(second.page.next_cursor).toBeNull();
    for (const url of [path(a) + "?cursor=" + cursor, a.grants + "?cursor=" + historyCursor])
      expect(await f.web(a, url)).toMatchObject({
        status: 400,
        body: { error_code: "request.invalid_cursor" }
      });
  });
  it("按原接收时刻稳定分页，同毫秒不漏项，游标与筛选条件绑定", async () => {
    const a = await f.author(),
      p = await authorized(a),
      root = path(a);
    const list = [];
    for (const kind of types) list.push(await p.submit(kind));
    const [last, middle, first] = list.map((item) => item.contribution_id);
    if (!last || !middle || !first) throw new Error("交稿样本不足");
    await f.admin`UPDATE cli_contributions SET created_at='2026-01-01T00:00:00.000123Z' WHERE project_id=${a.project}`;
    await f.admin`UPDATE cli_contributions SET created_at='2026-01-01T00:00:00.000456Z' WHERE id=${last}`;
    const collected: string[] = [];
    let cursor: string | null = null;
    let initial = "";
    for (let i = 0; i < 3; i++) {
      const data = await f.web(
        a,
        root + "?chapter_id=" + a.chapter + "&limit=1" + (cursor ? "&cursor=" + cursor : "")
      );
      expect(data.status).toBe(200);
      const result = page.parse(data.body);
      expect(result.data).toHaveLength(1);
      collected.push(...result.data.map((item) => item.contribution_id));
      cursor = result.page.next_cursor;
      if (i === 0 && cursor) initial = cursor;
    }
    expect(collected).toEqual([last, ...[middle, first].sort().reverse()]);
    expect(cursor).toBeNull();
    expect(initial).not.toBe("");
    for (const invalid of [
      "cursor=" + initial,
      "chapter_id=" + a.chapter + "&operation_id=" + createUuidV7() + "&cursor=" + initial,
      "cursor=someinvalid"
    ]) {
      expect(await f.web(a, root + "?" + invalid)).toMatchObject({
        status: 400,
        body: { error_code: "request.invalid_cursor" }
      });
    }
    for (const invalid of [
      "operation_id=no",
      "chapter_id=",
      "chapter_id=" + a.chapter + "&chapter_id=" + a.chapter,
      "foo=1",
      "limit=0",
      "limit=1e2"
    ]) {
      expect(await f.web(a, root + "?" + invalid)).toMatchObject({
        status: 400,
        body: { error_code: "request.validation_failed" }
      });
    }
    expect((await f.web(a, root + "/" + first + "?project_id=" + a.project)).status).toBe(400);
  });
});
