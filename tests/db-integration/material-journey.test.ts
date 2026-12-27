/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：从作者保存、关联和留稿，到跨日分页、断连重进和清理并发，验收三类原件与用途。
 */

import { beforeEach, afterEach, expect, it } from "vitest";
import { createUuidV7 as uuid } from "@narrative-maestro/shared";
import type { MaterialReference } from "@narrative-maestro/core";
import type { AuthorFixture } from "./author-fixture.ts";
import { kinds, materialBook, listing, idOf } from "./material-book.ts";
import { day, historyTarget, retentionClock } from "./material-retention-book.ts";

let f: AuthorFixture, clock: ReturnType<typeof retentionClock>;
beforeEach(async () => {
  clock = retentionClock();
  clock.move(-20 * 60000);
  f = await clock.open();
});
afterEach(async () => {
  await f.close();
});
async function paged(b: ReturnType<typeof historyTarget>) {
  const items: ReturnType<typeof listing>["data"] = [];
  let cursor: string | null = null;
  do {
    const query: string = "?limit=1" + (cursor ? "&cursor=" + encodeURIComponent(cursor) : "");
    const result = await f.request(b.w, b.path(b.target.kind) + query);
    expect(result).toMatchObject({ status: 200, cache: "no-store" });
    const page = listing(result.body);
    expect(page.data).toHaveLength(1);
    expect(items.length).toBeLessThan(20);
    items.push(...page.data);
    cursor = page.page.next_cursor;
  } while (cursor);
  expect(new Set(items.map((p) => p.id)).size).toBe(items.length);
  expect(await b.list()).toEqual(items);
  return items;
}
const evening = "渡口🔑  \r\n纸条\n";
it.each(kinds)("%s 先手留，跨午夜只列一次共稿，分批清理并发新稿，跨连接重看授权证据", async (kind) => {
  const book = await materialBook(f);
  const b = historyTarget(f, kind, book);
  const field = kind === "manuscript" ? "content" : kind === "outline" ? "body" : "detailed_outline";
  const earlier = await b.edit(1, "正午的决定");
  const manual = idOf((await b.keep(kind, 2, undefined, "作者手留")).body);
  if (kind === "chapter_plan") {
    expect(
      (
        await f.request(
          b.w,
          b.path(kind).replace("/versions", "/confirmations"),
          { revision: 2, chapter_id: b.ids.manuscript, chapter_revision: 1 },
          "material.confirm:" + uuid()
        )
      ).status
    ).toBe(201);
  }
  clock.move(0);
  const last = await b.edit(2, evening);
  const ref: MaterialReference = {
    ...b.target,
    referenceId: uuid(),
    purpose: "review",
    snapshotId: last.snapshotId
  };
  expect(await f.tx(b.w, (tx) => tx.materials.protectSnapshot(ref))).toBe(true);
  clock.move(1);
  const morning = await b.edit(3, "晨雾");
  clock.move(17 * 60000);
  const blank = await b.edit(4, "");
  const rows = await paged(b);
  expect(rows.filter((p) => p.snapshot_id === last.snapshotId)).toMatchObject([{ operation: "day_start" }]);
  const opening = rows.find((p) => p.snapshot_id === last.snapshotId);
  if (!opening) throw new Error("隔夜开头未保留");
  expect(opening.id).not.toBe(last.id);
  expect(
    rows
      .filter((p) => p.snapshot_id === earlier.snapshotId)
      .map((p) => p.operation)
      .sort()
  ).toEqual(["checkpoint", "manual"]);
  expect(rows.filter((p) => p.operation === "link")).toHaveLength(kind === "chapter_plan" ? 1 : 0);
  const retained = rows.find((p) => p.operation === "before_replace");
  expect(retained?.snapshot_id).toBe(morning.snapshotId);
  if (!retained) throw new Error("未保全清空前原件");
  expect(await b.detail(last.id)).toMatchObject({
    status: 200,
    body: { data: { original: { [field]: evening } } }
  });
  expect(await b.detail(blank.id)).toMatchObject({
    status: 200,
    body: { data: { original: { [field]: "" }, source_ranges: [] } }
  });
  clock.move(2 * day);
  expect(await paged(b)).toEqual(rows);
  clock.move(day * 30 + 1);
  await f.tx(b.w, async (tx) => {
    const result = await tx.materials.pruneHistory(b.target);
    expect(result.points).toBeGreaterThan(0);
    expect((await b.write(kind, 5, "新一章")).status).toBe(200);
  });
  await f.close();
  f = await clock.open();
  const reopened = historyTarget(f, kind, book);
  expect((await reopened.detail(last.id)).status).toBe(404);
  expect(await reopened.detail(opening.id)).toMatchObject({
    status: 200,
    body: {
      data: {
        source: "author",
        original: { [field]: evening },
        source_ranges: [
          { start: 0, end: Array.from(evening).length, source: kind === "manuscript" ? "author" : "unknown" }
        ]
      }
    }
  });
  const latest = await reopened.end();
  expect(await reopened.detail(latest.id)).toMatchObject({
    body: { data: { original: { [field]: "新一章" } } }
  });
  clock.move(day * 62);
  await reopened.sweep();
  const survivors = await paged(reopened);
  expect(survivors.map((r) => r.operation).sort()).toEqual(
    kind === "chapter_plan" ? ["before_replace", "link", "manual"] : ["before_replace", "manual"]
  );
  expect(await reopened.detail(manual)).toMatchObject({
    status: 200,
    body: { data: { original: { [field]: "正午的决定" } } }
  });
  expect(await reopened.detail(retained.id)).toMatchObject({
    status: 200,
    body: { data: { original: { [field]: "晨雾" } } }
  });
  expect(await reopened.read(latest.snapshotId)).toMatchObject({
    original: { [kind === "chapter_plan" ? "detailedOutline" : field]: "新一章" }
  });
  expect(await f.tx(b.w, (tx) => tx.materials.readReference(ref))).toMatchObject({
    original: { revision: 3 },
    sourceRanges: [{ start: 0, end: Array.from(evening).length }]
  });
  expect(await f.tx(b.w, (tx) => tx.materials.releaseSnapshot(ref))).toBe(true);
  expect(await reopened.read(last.snapshotId)).toBeNull();
});
it("无变化再次同步正文不会让跨日相同文字多列，而手留的两次决定均可见", async () => {
  const b = historyTarget(f, "manuscript", await materialBook(f));
  const p = await b.edit(1, evening);
  expect((await b.keep("manuscript", 2)).status).toBe(201);
  expect((await b.write("manuscript", 2, evening)).status).toBe(200);
  expect((await b.keep("manuscript", 3)).status).toBe(201);
  clock.move(1);
  await b.edit(3, "晨雾");
  const rows = await paged(b);
  expect(rows.filter((r) => r.operation === "manual")).toHaveLength(2);
  expect(rows.map((r) => r.operation).filter((op) => op !== "manual")).toEqual([
    "day_end",
    "day_start",
    "day_start"
  ]);
  expect((await b.detail(p.id)).status).toBe(200);
});

it.each(["来源", "依据"])("跨日文字相同但%s不同，不能因相同句子丢失历史", async (mode) => {
  const b = historyTarget(f, "manuscript", await materialBook(f));
  const old = await b.edit(1, "钥匙🔑");
  const writerId = uuid();
  // 固定尚未接入的下游来源交换，或章节依据变更。保留完全相同的文字。
  if (mode === "来源") {
    const changed = [{ source: "external_cli", sourceId: writerId, sourceStart: 4, start: 0, end: 3 }];
    await f.sql`update chapters set draft_sources=${JSON.stringify(changed)}::jsonb,draft_revision=3 where id=${b.ids.manuscript}`;
  } else {
    await f.sql`update chapters set revision=2 where id=${b.ids.manuscript}`;
  }
  clock.move(1);
  const revision = mode === "来源" ? 3 : 2;
  expect(
    (
      await f.request(
        b.w,
        b.chapterPath + "/draft",
        {
          draft_revision: revision,
          chapter_revision: mode === "来源" ? 1 : 2,
          base_git_ref: null,
          draft_content_temp: "清晨",
          draft_session_id: b.session,
          client_updated_at: new Date().toISOString(),
          ...(mode === "依据" ? { adopt_current_base: true } : {})
        },
        undefined,
        "PATCH"
      )
    ).status
  ).toBe(200);
  const rows = await paged(b);
  expect(rows.some((p) => p.id === old.id)).toBe(true);
  expect(await b.detail(old.id)).toMatchObject({
    body: {
      data: { original: { content: "钥匙🔑", chapter_revision: 1 }, source_ranges: [{ source: "author" }] }
    }
  });
  const second = rows.find((p) => p.operation === "day_start");
  if (!second) throw new Error("未找到新日的起点");
  expect(second.snapshot_id).not.toBe(old.snapshotId);
  expect(await b.detail(second.id)).toMatchObject({
    body: {
      data: {
        original: { content: "钥匙🔑", chapter_revision: mode === "来源" ? 1 : 2 },
        source_ranges:
          mode === "来源"
            ? [{ source: "external_cli", source_id: writerId, source_start: 4 }]
            : [{ source: "author" }]
      }
    }
  });
});

it.each(kinds)(
  "%s 当天回到开写原文，收尾和开写保留两个时间，列表只列一次，真正的中间稿不能漏",
  async (kind) => {
    const b = historyTarget(f, kind, await materialBook(f));
    const past = await b.edit(1, "最初");
    clock.move(1);
    await b.edit(2, "第一遍");
    const opened = (await b.list()).find((r) => r.snapshot_id === past.snapshotId);
    if (!opened) throw new Error("缺少跨日共同原文");
    clock.move(60000);
    const end = await b.edit(3, "最初");
    const rows = await paged(b);
    expect(rows.map((r) => r.operation)).toEqual(["day_end", "day_start"]);
    expect(rows[0]?.id).toEqual(end.id);
    expect((await b.detail(opened.id)).status).toBe(200);
    expect((await b.detail(past.id)).status).toBe(200);
    clock.move(16 * 60000);
    await b.edit(4, "真实中间稿");
    clock.move(32 * 60000);
    await b.edit(5, "最初");
    const later = await paged(b);
    expect(later.map((r) => r.operation)).toEqual(["day_end", "checkpoint", "day_start", "day_start"]);
    expect((await b.detail(opened.id)).status).toBe(200);
  }
);
