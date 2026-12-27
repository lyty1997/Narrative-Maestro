/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：真实保存跨午夜和十五分钟边界，重新连接后回读每个已同步原件。
 */

import * as recorder from "../../packages/core/src/repositories/pg/material-stage.ts";
import { createUuidV7 as uuid } from "@narrative-maestro/shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { openAuthorFixture, type AuthorFixture } from "./author-fixture.ts";
import { materialBook, listing, kinds, originalText, type Kind } from "./material-book.ts";

let now: Date;
let f: AuthorFixture;
const at = (time: string) => {
  now = new Date("2026-06-" + time + "Z");
};
beforeEach(async () => {
  at("10T15:25:00");
  f = await openAuthorFixture(() => now);
});
afterEach(async () => {
  await f.close();
});
async function stages(x: Awaited<ReturnType<typeof materialBook>>, kind: Kind) {
  const data = listing((await x.get(kind)).body).data;
  return data.filter((p) => ["day_start", "day_end", "checkpoint"].includes(p.operation)).reverse();
}
describe("作者的编辑日", () => {
  it.each([
    { order: kinds, finish: "留稿再丢弃" },
    { order: [...kinds].reverse(), finish: "跨日再留稿" },
    { order: [kinds[1], kinds[0], kinds[2]], finish: "直接丢弃" }
  ])("三类材料按 $order 交错编辑，大写工作稿会话可$finish", async ({ order, finish }) => {
    const x = await materialBook(f);
    const session = "018F0000-ABCD-7000-8000-00000000FACE";
    for (const kind of order) {
      expect((await x.write(kind, 1, kind + "A", session)).status).toBe(200);
    }
    const end = (await stages(x, "manuscript")).find((row) => row.operation === "day_end");
    expect(end?.snapshot_id).toBeDefined();
    if (finish === "跨日再留稿") {
      at("10T16:01:00");
      for (const kind of [...order].reverse()) {
        expect((await x.write(kind, 2, kind + "B")).status).toBe(200);
        expect((await x.keep(kind, 3)).status).toBe(201);
      }
    } else {
      if (finish === "留稿再丢弃") {
        for (const kind of [...order].reverse()) expect((await x.keep(kind, 2)).status).toBe(201);
      }
      expect(
        (
          await f.request(
            x.w,
            x.chapterPath + "/draft/discard",
            { draft_revision: 2 },
            "chapter.draft.discard:" + uuid()
          )
        ).status
      ).toBe(200);
    }
    const copies = listing((await x.get("manuscript")).body).data.filter(
      (row) => row.snapshot_id === end?.snapshot_id
    );
    expect(copies.map((row) => row.operation)).toContain(
      finish === "跨日再留稿" ? "day_start" : "before_discard"
    );
    for (const row of copies) {
      expect(await x.get("manuscript", "/" + row.id)).toMatchObject({
        body: {
          data: {
            original: {
              draft_session_id: session.toLowerCase(),
              content: "manuscriptA"
            }
          }
        }
      });
    }
  });
  it.each([
    ["章节版本", 2, null],
    ["文件引用", 1, "b".repeat(40)],
    ["从未知改为有据", 1, null]
  ] as const)("同文明确换用新依据（%s）也更新收尾，换会话重存不重复记稿", async (_, revision, ref) => {
    const x = await materialBook(f);
    expect((await x.write("manuscript", 1, originalText)).status).toBe(200);
    const id = x.ids.manuscript;
    await f.sql`UPDATE chapters SET revision=${revision},git_ref=${ref},
      draft_base_chapter_revision=${revision === 1 && ref === null ? null : 1} WHERE id=${id}`;
    const save = (draft_revision: number, adopt: boolean) =>
      f.request(
        x.w,
        x.chapterPath + "/draft",
        {
          chapter_revision: revision,
          draft_revision,
          base_git_ref: ref,
          draft_session_id: uuid(),
          draft_content_temp: originalText,
          client_updated_at: now.toISOString(),
          ...(adopt ? { adopt_current_base: true } : {})
        },
        undefined,
        "PATCH"
      );
    at("10T15:41:00");
    expect(await save(2, false)).toMatchObject({
      status: 409,
      body: { error_code: "chapter.draft_base_conflict" }
    });
    expect((await save(2, true)).status).toBe(200);
    const rows = await stages(x, "manuscript");
    const latest = rows.at(-1);
    expect(latest).toMatchObject({ operation: "day_end", created_at: now.toISOString() });
    if (!latest) throw new Error("缺少新收尾");
    expect(await x.get("manuscript", "/" + latest.id)).toMatchObject({
      status: 200,
      body: {
        data: {
          original: {
            content: originalText,
            draft_revision: 3,
            draft_base_git_ref: ref,
            draft_base_chapter_revision: revision
          }
        }
      }
    });
    at("10T15:58:00");
    expect((await save(3, false)).status).toBe(200);
    expect(await stages(x, "manuscript")).toEqual(rows);
  });

  it("正文回到相同文字却已失去原有来源证据，两份分别保留", async () => {
    const x = await materialBook(f);
    const span = { start: 0, end: 1, source: "writer", sourceId: x.session, sourceStart: 0 };
    await f.sql`UPDATE chapters SET draft_content_temp='灯',draft_session_id=${x.session},draft_revision=2,
 draft_updated_at=now(),draft_base_chapter_revision=1,draft_sources=${JSON.stringify([span])}::jsonb WHERE id=${x.ids.manuscript}`;
    expect((await x.write("manuscript", 2, "烛")).status).toBe(200);
    at("10T15:29:00");
    expect((await x.write("manuscript", 3, "灯")).status).toBe(200);
    at("10T15:41:00");
    expect((await x.write("manuscript", 4, "走")).status).toBe(200);
    const rows = await stages(x, "manuscript");
    expect(rows.map((p) => p.operation)).toEqual(["day_start", "checkpoint", "day_end"]);
    if (!rows[0] || !rows[1]) throw new Error("缺少来源对照稿");
    expect(await x.get("manuscript", "/" + rows[0].id)).toMatchObject({
      body: {
        data: { original: { content: "灯" }, source_ranges: [{ source: "writer", source_id: x.session }] }
      }
    });
    expect(await x.get("manuscript", "/" + rows[1].id)).toMatchObject({
      body: { data: { original: { content: "灯" }, source_ranges: [{ source: "unknown" }] } }
    });
  });
  it("只修改大纲标题或安排约束也按完整内容留稿，等价 JSON 无新记录", async () => {
    const x = await materialBook(f);
    const update = (path: string, body: unknown) =>
      f.request(x.w, "/api/v1/" + path, body, undefined, "PATCH");
    const rule = "rules/" + x.ids.chapter_plan;
    expect((await update("outlines/" + x.ids.outline, { revision: 1, title: "归舟" })).status).toBe(200);
    expect(
      (await update(rule, { revision: 1, writing_constraints: { pov: "third", tone: "沉静" } })).status
    ).toBe(200);
    const plan = await stages(x, "chapter_plan");
    const outline = await stages(x, "outline");
    expect([plan.length, outline.length]).toEqual([2, 2]);
    at("10T15:41:00");
    expect(
      (await update(rule, { revision: 2, writing_constraints: { tone: "沉静", pov: "third" } })).status
    ).toBe(200);
    expect(await stages(x, "chapter_plan")).toEqual(plan);
    if (!plan[1] || !outline[1]) throw new Error("缺少约束或标题留稿");
    expect(await x.get("chapter_plan", "/" + plan[1].id)).toMatchObject({
      body: { data: { original: { writing_constraints: { tone: "沉静", pov: "third" } } } }
    });
    expect(await x.get("outline", "/" + outline[1].id)).toMatchObject({
      body: { data: { original: { title: "归舟", body: originalText } } }
    });
  });
  it("同毫秒游标在当日收尾固定后不重读该行，先前收尾仍可按原号读回", async () => {
    const x = await materialBook(f);
    expect((await x.write("manuscript", 1, "开头")).status).toBe(200);
    const first = listing((await x.get("manuscript", "?limit=1")).body);
    const id = first.data[0]?.id,
      cursor = first.page.next_cursor;
    expect(first.data[0]?.operation).toBe("day_end");
    if (!cursor || !id) throw new Error("缺少留稿游标");
    at("10T15:41:00");
    expect((await x.write("manuscript", 2, "继续")).status).toBe(200);
    expect(await x.get("manuscript", "?limit=1&cursor=" + encodeURIComponent(cursor))).toMatchObject({
      body: { data: [{ operation: "day_start" }], page: { next_cursor: null } }
    });
    expect(await x.get("manuscript", "/" + id)).toMatchObject({
      body: { data: { operation: "checkpoint", original: { content: "开头" } } }
    });
  });
  it.each(kinds)("%s 阶段稿写完后中断，保留最后一次成功收尾和来源，失败稿不占用编辑版本", async (kind) => {
    const x = await materialBook(f);
    expect((await x.write(kind, 1, "已同步")).status).toBe(200);
    const last = await stages(x, kind);
    const original = recorder.recordStage;
    const fail = vi.spyOn(recorder, "recordStage").mockImplementationOnce(async (...args) => {
      await original(...args);
      throw new Error("模拟阶段稿保全后断连");
    });
    try {
      expect((await x.write(kind, 2, "失败稿")).status).toBe(500);
      expect(fail).toHaveBeenCalledOnce();
    } finally {
      fail.mockRestore();
    }
    expect(await stages(x, kind)).toEqual(last);
    const end = last.at(-1);
    if (!end) throw new Error("原稿不见");
    expect(await x.get(kind, "/" + end.id)).toMatchObject({
      status: 200,
      body: { data: { source_ranges: [{ start: 0, end: 3 }] } }
    });
    expect((await x.write(kind, 2, "恢复")).status).toBe(200);
    expect((await x.get(kind, "/" + end.id)).status).toBe(404);
  });

  it.each(kinds)("%s 间隔内改来又改回，上次阶段稿和相同来源不重复出现", async (kind) => {
    const x = await materialBook(f);
    expect((await x.write(kind, 1, "留灯")).status).toBe(200);
    at("10T15:43:00");
    expect((await x.write(kind, 2, "熄灯")).status).toBe(200);
    at("10T15:50:00");
    expect((await x.write(kind, 3, "留灯")).status).toBe(200);
    at("10T15:58:00");
    expect((await x.write(kind, 4, "离开")).status).toBe(200);
    const rows = await stages(x, kind);
    expect(rows.map((p) => p.operation)).toEqual(["day_start", "checkpoint", "day_end"]);
    expect(rows[1]?.created_at).toBe("2026-06-10T15:25:00.000Z");
  });

  it.each(kinds)("%s 从开写算边界，保留当时最新已存稿，隔夜原件共用，断开后仍能回看", async (kind) => {
    const x = await materialBook(f);
    expect((await x.write(kind, 1, "开头")).status).toBe(200);
    at("10T15:39:59.999");
    expect((await x.write(kind, 2, "被覆盖")).status).toBe(200);
    at("10T15:40:00");
    expect((await x.write(kind, 3, "十五分钟")).status).toBe(200);
    const due = (await stages(x, kind)).at(-1);
    expect(due).toMatchObject({ operation: "day_end", created_at: now.toISOString() });
    at("10T15:41:00");
    expect((await x.write(kind, 4, "第二段")).status).toBe(200);
    at("10T15:54:34");
    expect((await x.write(kind, 5, "半小时🔑  \r\n")).status).toBe(200);
    at("10T15:59:59.999");
    expect((await x.write(kind, 6, "昨晚收尾")).status).toBe(200);
    const night = (await stages(x, kind)).at(-1);
    if (!night?.snapshot_id) throw new Error("缺少前夜收尾");
    at("10T16:00:00");
    expect((await x.write(kind, 7, "今早第一笔")).status).toBe(200);
    const rows = await stages(x, kind);
    expect(rows.map((r) => r.operation)).toEqual([
      "day_start",
      "checkpoint",
      "checkpoint",
      "day_start",
      "day_end"
    ]);
    expect(rows[1]?.id).toBe(due?.id);
    expect(rows[3]?.snapshot_id).toBeTruthy();
    expect(rows[3]?.snapshot_id).toEqual(night.snapshot_id);
    expect(rows[3]?.id).not.toEqual(night.id);
    await f.close();
    at("13T16:00:01");
    f = await openAuthorFixture(() => now);
    const again = await f.request(x.w, x.path(kind));
    expect(listing(again.body).data.reverse()).toEqual(rows);
    const field = kind === "manuscript" ? "content" : kind === "outline" ? "body" : "detailed_outline";
    const values = [
      kind === "manuscript" ? null : originalText,
      "十五分钟",
      "半小时🔑  \r\n",
      "昨晚收尾",
      "今早第一笔"
    ];
    expect(await f.request(x.w, x.path(kind) + "/" + night.id)).toMatchObject({
      status: 200,
      body: { data: { operation: "day_end", original: { [field]: "昨晚收尾" } } }
    });
    for (const [i, item] of rows.entries()) {
      expect(await f.request(x.w, x.path(kind) + "/" + item.id)).toMatchObject({
        status: 200,
        cache: "no-store",
        body: { data: { id: item.id, original: { [field]: values[i] } } }
      });
    }
  });
  it.each(kinds)("%s 读、原样再存和旧版本失败均不延期，空档只固定一份", async (kind) => {
    const x = await materialBook(f);
    expect((await x.write(kind, 1, "只写一次")).status).toBe(200);
    const first = await stages(x, kind);
    expect(first).toHaveLength(2);
    at("10T15:59:00");
    expect((await x.write(kind, 2, "过了两个间隔")).status).toBe(200);
    const rows = await stages(x, kind);
    expect(rows.map((x) => x.operation)).toEqual(["day_start", "checkpoint", "day_end"]);
    expect(rows[1]?.id).toBe(first[1]?.id);
    at("11T16:35:01");
    expect((await x.write(kind, 2, "写入失败")).status).toBe(409);
    expect((await x.write(kind, 3, "过了两个间隔")).status).toBe(200);
    at("12T16:35:01");
    expect(await stages(x, kind)).toEqual(rows);
  });
  it("本地日界读取作者设置而非固定北京时间，同一瞬间的前一秒单独收尾", async () => {
    const x = await materialBook(f);
    await f.sql`UPDATE users SET timezone='America/Los_Angeles' WHERE id=${x.w.userId}`;
    at("11T06:59:59");
    expect((await x.write("manuscript", 1, "入夜")).status).toBe(200);
    const night = (await stages(x, "manuscript")).at(-1);
    at("11T07:00:00");
    expect((await x.write("manuscript", 2, "次日")).status).toBe(200);
    const rows = await stages(x, "manuscript");
    expect(rows.map((r) => r.operation)).toEqual(["day_start", "day_start", "day_end"]);
    expect(night?.snapshot_id).toBe(rows[1]?.snapshot_id);
  });
});
