/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：验证独立计划的作者确认、稳定归属、历史原件与跨窗口竞争。
 */

import { prepareChapterReviewContext } from "../../packages/core/src/services/chapter-review-basis.ts";
import { beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";
import { createUuidV7 as uuid } from "@narrative-maestro/shared";
import { openAuthorFixture, type AuthorBook, type AuthorFixture } from "./author-fixture.ts";

let f: AuthorFixture;
beforeAll(async () => {
  f = await openAuthorFixture();
  return f.close;
});
const idOf = (value: unknown): string => z.object({ data: z.object({ id: z.guid() }) }).parse(value).data.id;
const planText = "渡口🔑  \r\n救人，留一纸字条。 ";
function plan(who: AuthorBook, volume = who.volume, text = planText) {
  return f.request(
    who,
    who.p + "/rules",
    {
      volume_id: volume,
      chapter_number: 1,
      detailed_outline: text,
      hook_design: {
        ending_hook: "暗号",
        author_intents: [{ id: who.volume, kind: "suspense", summary: "留白" }]
      },
      writing_constraints: { pov: "first" }
    },
    "rule.create:" + uuid()
  );
}
async function chapter(who: AuthorBook, n = 1, volume = who.volume): Promise<string> {
  const result = await f.request(
    who,
    who.p + "/chapters",
    { chapter_number: n, title: "江水", volume_id: volume },
    "chapter.create:" + uuid()
  );
  expect(result.status).toBe(201);
  return idOf(result.body);
}
const url = (w: AuthorBook, id: string): string => w.p + "/materials/chapter_plan/" + id;
const input = (id: string) => ({ revision: 1, chapter_id: id, chapter_revision: 1 });
const key = (): string => "material.confirm:" + uuid();

describe("作者确认的本章安排", () => {
  it("两卷同号分别建计划，单独确认一份，换卷和改写后按原身份读取旧依据", async () => {
    const who = await f.author(),
      v = uuid();
    await f.sql`INSERT INTO volumes(tenant_id,project_id,id,volume_number,title,chapter_range)
    VALUES(${who.tenantId},${who.project},${v},2,'下卷','[1,100001)')`;
    const first = await plan(who),
      second = await plan(who, v, "另一份计划");
    expect([first.status, second.status]).toEqual([201, 201]);
    expect(await plan(who, v)).toMatchObject({ status: 409, body: { error_code: "rule.chapter_conflict" } });
    const a = idOf(first.body),
      b = idOf(second.body),
      link = url(who, a),
      id = await chapter(who, 70);
    const page = await f.request(who, who.p + "/rules?chapter_number=1");
    expect(page.body).toMatchObject({
      data: [{ id: a }, { id: b }].sort((x, y) => x.id.localeCompare(y.id))
    });
    const operation = key(),
      receipt = await f.request(who, link + "/confirmations", input(id), operation);
    expect(receipt).toMatchObject({
      status: 201,
      cache: "no-store",
      body: {
        data: {
          material_id: a,
          chapter_id: id,
          revision: 1,
          chapter_revision: 1,
          catalog_revision: 2,
          operation: "link",
          source: "author"
        }
      }
    });
    const version = idOf(receipt.body);
    await f.sql`UPDATE chapters SET volume_id=${v} WHERE id=${id}`;
    await chapter(who);
    expect(
      (
        await f.request(
          who,
          "/api/v1/rules/" + a,
          { revision: 1, detailed_outline: "改稿" },
          undefined,
          "PATCH"
        )
      ).status
    ).toBe(200);
    const history = await f.request(who, link + "/versions?limit=3");
    expect(history).toMatchObject({
      status: 200,
      cache: "no-store",
      body: {
        data: [
          { operation: "day_end", revision: 2 },
          { id: version, chapter_id: id, revision: 1, operation: "link" },
          { operation: "day_start", revision: 1 }
        ],
        page: { has_more: false }
      }
    });
    expect(JSON.stringify(history.body)).not.toContain("救人");
    const original = await f.request(who, link + "/versions/" + version);
    expect(original).toMatchObject({
      status: 200,
      cache: "no-store",
      body: {
        data: {
          chapter_id: id,
          catalog_revision: 2,
          original: {
            id: a,
            volume_id: who.volume,
            chapter_number: 1,
            revision: 1,
            detailed_outline: planText,
            writing_constraints: { pov: "first" },
            hook_design: {
              ending_hook: "暗号",
              author_intents: [{ id: who.volume, kind: "suspense", summary: "留白" }]
            }
          }
        }
      }
    });
    expect(await f.request(who, url(who, b) + "/versions")).toMatchObject({
      status: 200,
      body: { data: [{ operation: "day_end", revision: 1, chapter_id: null }] }
    });
    expect(await f.request(who, url(who, b) + "/versions/" + version)).toMatchObject({ status: 404 });
    expect(await f.request(who, link + "/confirmations", input(id), operation)).toMatchObject({
      status: 201,
      body: { data: { id: version } }
    });
    expect(await f.request(who, url(who, b) + "/confirmations", input(id), operation)).toMatchObject({
      status: 409,
      body: { error_code: "request.idempotency_conflict" }
    });
  });
  it("只有原位置或旧建章断言时不认领，晚到版本无写入", async () => {
    const w = await f.author(),
      a = idOf((await plan(w)).body),
      p = url(w, a);
    const r = await f.request(
      w,
      w.p + "/chapters",
      { title: "旧章", chapter_number: 1, rule_id: a },
      "chapter.create:" + uuid()
    );
    const id = idOf(r.body),
      endpoint = p + "/confirmations";
    expect(await f.request(w, p + "/versions")).toMatchObject({
      status: 200,
      body: { data: [{ operation: "day_end", revision: 1, chapter_id: null }] }
    });
    expect(await f.request(w, endpoint, { ...input(id), revision: 2 }, key())).toMatchObject({
      status: 409,
      body: { error_code: "rule.revision_conflict", current: { id: a, revision: 1 } }
    });
    await f.sql`UPDATE chapters SET revision=revision+1 WHERE id=${id}`;
    expect(await f.request(w, endpoint, input(id), key())).toMatchObject({
      status: 409,
      body: { error_code: "chapter.revision_conflict", current: { id, revision: 2 } }
    });
    expect(await f.request(w, p + "/versions")).toMatchObject({
      status: 200,
      body: { data: [{ operation: "day_end", revision: 1, chapter_id: null }] }
    });
  });
  it("计划绑到别章后，同号建章不能再断言它是自己的安排", async () => {
    const w = await f.author(),
      a = idOf((await plan(w)).body),
      id = await chapter(w, 18);
    expect((await f.request(w, url(w, a) + "/confirmations", input(id), key())).status).toBe(201);
    const create = await f.request(
      w,
      w.p + "/chapters",
      { chapter_number: 1, title: "同号", rule_id: a },
      "chapter.create:" + uuid()
    );
    expect(create).toMatchObject({ status: 404, body: { error_code: "rule.not_found" } });
  });
  it("旧入口按作者指定的计划和原章冻结，不能把已关联计划送给同号新章", async () => {
    const w = await f.author(),
      a = idOf((await plan(w)).body),
      id = await chapter(w, 18),
      other = await chapter(w, 1);
    expect((await f.request(w, url(w, a) + "/confirmations", input(id), key())).status).toBe(201);
    const basis = (chapterId: string) =>
      prepareChapterReviewContext(
        f.tx,
        w,
        "chapter.publish",
        {
          chapterId,
          chapterRevision: 1,
          draftRevision: 1,
          baseGitRef: null,
          commitMessage: "手稿",
          submitForReview: true,
          reviewRuleId: a,
          reviewRuleRevision: 1
        },
        { operationType: "chapter.publish", idempotencyKey: "chapter.publish:" + uuid() }
      );
    const targets = [
      (await basis(id)).review_basis?.rule_id ?? null,
      (await basis(other)).review_basis?.rule_id ?? null
    ];
    expect(targets).toEqual([a, null]);
  });
  it("同一计划不能在两窗分别绑定两个原章，异键也不能覆盖", async () => {
    const w = await f.author(),
      a = idOf((await plan(w)).body),
      p = url(w, a);
    const ids = [await chapter(w), await chapter(w, 2)];
    const outcomes = await Promise.all(ids.map((id) => f.request(w, p + "/confirmations", input(id), key())));
    expect(outcomes.map((r) => r.status).sort()).toEqual([201, 409]);
    expect(outcomes.find((r) => r.status === 409)?.body).toMatchObject({
      error_code: "rule.chapter_conflict"
    });
    const selected = ids[outcomes.findIndex((r) => r.status === 201)];
    expect(await f.request(w, p + "/versions")).toMatchObject({
      status: 200,
      body: {
        data: [
          { chapter_id: selected, operation: "link" },
          { operation: "day_end", chapter_id: null }
        ]
      }
    });
  });
  it("同作者跨书不能串用原件，两份安排抢一章时只有赢家留下证据", async () => {
    const w = await f.author(),
      p2 = uuid(),
      v = uuid(),
      chapterId = await chapter(w);
    await f.sql`INSERT INTO projects(id,tenant_id,title,template_id,git_repo_path)
     VALUES (${p2},${w.tenantId},'另一本书','xuanhuan',${p2})`;
    await f.sql`INSERT INTO volumes(id,tenant_id,project_id,volume_number,title,chapter_range)
     VALUES(${v},${w.tenantId},${w.project},2,'第二卷','[1,40)')`;
    const a = idOf((await plan(w)).body),
      b = idOf((await plan(w, v)).body);
    const wrong = url({ ...w, p: "/api/v1/projects/" + p2 }, a);
    expect(await f.request(w, wrong + "/versions")).toMatchObject({
      status: 404,
      body: { error_code: "rule.not_found" }
    });
    expect(await f.request(w, wrong + "/confirmations", input(chapterId), key())).toMatchObject({
      status: 404
    });
    const ops = [a, b].map((id) => ({ target: url(w, id), op: key() }));
    const responses = await Promise.all(
      ops.map(({ target, op }) => f.request(w, target + "/confirmations", input(chapterId), op))
    );
    expect(responses.map((r) => r.status).sort()).toEqual([201, 409]);
    for (const [i, { target, op }] of ops.entries()) {
      const result = responses[i];
      if (!result) throw new Error("确认结果缺失");
      const history = await f.request(w, target + "/versions");
      const replay = await f.request(w, target + "/confirmations", input(chapterId), op);
      expect(replay.status).toBe(result.status);
      if (result.status === 201) {
        expect(idOf(replay.body)).toBe(idOf(result.body));
        expect(history.body).toMatchObject({
          data: [
            { id: idOf(result.body), operation: "link" },
            { operation: "day_end", chapter_id: null }
          ]
        });
      } else {
        expect(replay.body).toMatchObject({ error_code: "rule.chapter_conflict" });
        expect(history.body).toMatchObject({
          data: [{ operation: "day_end", revision: 1, chapter_id: null }]
        });
      }
    }
    const other = await f.author();
    expect(
      await f.tx({ ...w, userId: other.userId }, (tx) => tx.materials.links(w.project, a, chapterId))
    ).toEqual([]);
    expect(await f.tx(w, (tx) => tx.materials.links(w.project, a, chapterId))).toHaveLength(1);
  });
  it("拒绝跨书跨作者、伪身份、失效重放和错误写操作", async () => {
    const w = await f.author(),
      stranger = await f.author(),
      a = idOf((await plan(w)).body),
      p = url(w, a),
      id = await chapter(w),
      other = await chapter(stranger),
      confirm = p + "/confirmations";
    expect(await f.request(stranger, p + "/versions")).toMatchObject({ status: 404, cache: "no-store" });
    expect(await f.request(w, confirm, input(other), key())).toMatchObject({
      status: 404,
      cache: "no-store"
    });
    expect(await f.request(w, confirm, { ...input(id), user_id: stranger.userId }, key())).toMatchObject({
      status: 400
    });
    expect(await f.request(w, confirm, input(id), "chapter.create:" + uuid())).toMatchObject({ status: 400 });
    expect(await f.request(w, confirm, input(id), key(), "POST", "bad")).toMatchObject({
      status: 403,
      cache: "no-store"
    });
    const op = key(),
      result = await f.request(w, confirm, input(id), op);
    expect(result.status).toBe(201);
    await f.sql`UPDATE projects SET deleted_at=now() WHERE id=${w.project}`;
    expect(await f.request(w, confirm, input(id), op)).toMatchObject({ status: 404, cache: "no-store" });
    expect(await f.request(w, p + "/versions/" + idOf(result.body))).toMatchObject({
      status: 404,
      cache: "no-store"
    });
  });
});
