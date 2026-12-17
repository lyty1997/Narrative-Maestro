/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：验证到期阶段点、共享原件与留稿在真实租户事务中的回收边界。
 */

import { beforeEach, afterEach, expect, it } from "vitest";
import { createUuidV7 as uuid } from "@narrative-maestro/shared";
import type { MaterialReference } from "@narrative-maestro/core";
import { kinds } from "./material-book.ts";
import type { AuthorFixture } from "./author-fixture.ts";
import { day, historyBook, retentionClock } from "./material-retention-book.ts";
let f: AuthorFixture, clock: ReturnType<typeof retentionClock>;
beforeEach(async () => {
  clock = retentionClock();
  f = await clock.open();
});
afterEach(async () => {
  await f.close();
});

it.each(kinds)("%s 跨日共文，首点过期不带走次日开头，最后活动版本保持可读", async (kind) => {
  const b = await historyBook(f, kind);
  const night = await b.edit(1, "昨夜🔑 \r\n");
  clock.move(1);
  const morning = await b.edit(2, "清晨");
  const original = await b.read(night.snapshotId);
  const opening = (await b.list()).find(
    (x) => x.operation === "day_start" && x.snapshot_id === night.snapshotId
  );
  if (!opening) throw new Error("次日起点不存在");
  expect(original?.sourceRanges).toMatchObject([{ start: 0, end: 6 }]);
  clock.move(day * 30);
  expect(await b.list()).toHaveLength(3);
  expect((await b.detail(night.id)).status).toBe(200);
  clock.move(day * 30 + 1);
  expect((await b.detail(night.id)).status).toBe(404);
  expect((await b.detail(opening.id)).status).toBe(200);
  expect((await b.list()).map((i) => i.id)).toEqual([morning.id, opening.id]);
  // 仅查看时就算已过期也不在读路径写库。
  expect(await b.sweep()).toEqual({ points: 2, snapshots: 1 });
  expect(await b.read(night.snapshotId)).toEqual(original);
  clock.move(day * 30 + 2);
  expect(await b.list()).toEqual([]);
  expect(await b.sweep()).toEqual({ points: 2, snapshots: 1 });
  expect(await b.read(night.snapshotId)).toBeNull();
  expect((await b.read(morning.snapshotId))?.original).toMatchObject({ revision: 3 });
  expect(await b.sweep()).toEqual({ points: 0, snapshots: 0 });
});
it.each(kinds)("%s 手留、清空前及有变化的最新空稿分别保留，写入时自动清理其他到期点", async (kind) => {
  const b = await historyBook(f, kind);
  const manual = await b.edit(1, "手动保存");
  expect((await b.keep(kind, 2)).status).toBe(201);
  clock.move(day);
  const gone = await b.edit(2, "过期");
  clock.move(2 * day);
  const old = await b.edit(3, "清空前");
  clock.move(3 * day);
  const empty = await b.edit(4, "");
  clock.move(40 * day);
  expect((await b.list()).map((i) => i.operation).sort()).toEqual(["before_replace", "manual"]);
  expect(await b.read(gone.snapshotId)).not.toBeNull();
  const last = await b.edit(5, "重开");
  expect(await b.read(gone.snapshotId)).toBeNull();
  clock.move(80 * day);
  await b.sweep();
  expect((await b.read(manual.snapshotId))?.original).toMatchObject({ revision: 2 });
  expect((await b.read(old.snapshotId))?.original).toMatchObject({ revision: 4 });
  expect(await b.read(empty.snapshotId)).toBeNull();
  expect((await b.read(last.snapshotId))?.original).toMatchObject({ revision: 6 });
  for (const r of await b.list()) expect((await b.detail(r.id)).status).toBe(200);
});

it.each(kinds)("%s 五种用途依次解除，只在最后引用消失时回收准确原文和来源", async (kind) => {
  const b = await historyBook(f, kind);
  const p = await b.edit(1, "未同步依据🪶");
  const saved = await b.read(p.snapshotId);
  expect(saved?.sourceRanges).toMatchObject([{ start: 0, end: 6 }]);
  const report: MaterialReference = {
    ...b.target,
    snapshotId: p.snapshotId,
    purpose: "review",
    referenceId: uuid()
  };
  const pin = (ref: MaterialReference) => f.tx(b.w, (tx) => tx.materials.protectSnapshot(ref));
  const unpin = (ref: MaterialReference) => f.tx(b.w, (tx) => tx.materials.releaseSnapshot(ref));
  const read = (ref: MaterialReference) => f.tx(b.w, (tx) => tx.materials.readReference(ref));
  const refs: MaterialReference[] = [];
  for (const purpose of ["review", "approval", "import", "dispute", "unsynced"] as const) {
    const r = { ...report, purpose };
    expect(await pin(r)).toBe(true);
    refs.push(r);
  }
  // 替换未固定收尾时也不能删仍有引用的原件。
  const later = await b.edit(2, "新稿");
  expect((await b.detail(p.id)).status).toBe(404);
  expect(await pin(report)).toBe(true);
  const stale = { ...report, snapshotId: later.snapshotId };
  expect(await pin(stale)).toBe(false);
  expect(await unpin(stale)).toBe(false);
  expect(await read(stale)).toBeNull();
  expect(await pin({ ...report, materialId: uuid() })).toBe(false);
  expect(await unpin({ ...report, projectId: uuid() })).toBe(false);
  clock.move(32 * day);
  await b.sweep();
  for (const ref of refs) {
    expect(await read(ref)).toEqual(saved);
    expect(await unpin(ref)).toBe(true);
    expect(await unpin(ref)).toBe(false);
    expect(await read(ref)).toBeNull();
  }
  expect(await b.read(p.snapshotId)).toBeNull();
  expect(await pin(report)).toBe(false);
  expect(await b.read(later.snapshotId)).not.toBeNull();
});

it.each(["提交", "回滚"])("另一事务为旧原件新增报告引用后%s，清理跳过在途引用并能重入", async (outcome) => {
  const b = await historyBook(f, "manuscript");
  const p = await b.edit(1, "待查");
  const saved = await b.read(p.snapshotId);
  const ref: MaterialReference = {
    ...b.target,
    snapshotId: p.snapshotId,
    purpose: "review",
    referenceId: uuid()
  };
  clock.move(day);
  await b.edit(2, "清晨");
  clock.move(day * 35);
  const writer = f.tx(b.w, async (tx) => {
    expect(await tx.materials.protectSnapshot(ref)).toBe(true);
    expect(await b.sweep()).toEqual({ points: 2, snapshots: 1 });
    expect(await b.read(p.snapshotId)).toEqual(saved);
    if (outcome === "回滚") throw new Error("撤销引用");
    return true;
  });
  if (outcome === "回滚") await expect(writer).rejects.toThrow("撤销引用");
  else expect(await writer).toBe(true);
  const pending = outcome === "提交";
  expect(await b.sweep()).toEqual({ points: 2, snapshots: pending ? 0 : 1 });
  expect(await b.read(p.snapshotId)).toEqual(pending ? saved : null);
  expect(await f.tx(b.w, (tx) => tx.materials.readReference(ref))).toEqual(pending ? saved : null);
  if (pending) expect(await f.tx(b.w, (tx) => tx.materials.releaseSnapshot(ref))).toBe(true);
  expect(await b.read(p.snapshotId)).toBeNull();
});

it("越权、快照改写及清理中断均不改变作者的空稿、过期记录和待同步依据", async () => {
  const b = await historyBook(f, "manuscript");
  const p = await b.edit(1, "");
  const ref: MaterialReference = {
    ...b.target,
    snapshotId: p.snapshotId,
    purpose: "unsynced",
    referenceId: uuid()
  };
  expect(await f.tx(b.w, (tx) => tx.materials.protectSnapshot(ref))).toBe(true);
  await expect(
    f.appSql.begin(async (tx) => {
      await tx`select set_config('app.tenant_id',${b.w.tenantId},true),set_config('app.user_id',${b.w.userId},true)`;
      await tx`update material_snapshots set id=id where id=${p.snapshotId}`;
    })
  ).rejects.toMatchObject({ code: "42501" });
  clock.move(day * 31);
  const expected = { points: 2, snapshots: 1 };
  for (const stranger of [await f.author(), { ...b.w, userId: uuid() }]) {
    await f.tx(stranger, async (tx) => {
      expect(await tx.materials.protectSnapshot(ref)).toBe(false);
      expect(await tx.materials.readReference(ref)).toBeNull();
      expect(await tx.materials.releaseSnapshot(ref)).toBe(false);
      expect(await tx.materials.pruneHistory(b.target)).toEqual({ points: 0, snapshots: 0 });
    });
  }
  await expect(
    f.tx(b.w, async (tx) => {
      expect(await tx.materials.pruneHistory(b.target)).toEqual(expected);
      throw new Error("清理中断");
    })
  ).rejects.toThrow("清理中断");
  expect(await b.sweep()).toEqual(expected);
  expect(await f.tx(b.w, (tx) => tx.materials.releaseSnapshot(ref))).toBe(true);
  expect(await b.read(p.snapshotId)).toMatchObject({
    original: { content: "", revision: 2 },
    sourceRanges: []
  });
});

it("原引用重放已取得共享锁时并发解除，同一事务重查不能发生锁倒序", async () => {
  const b = await historyBook(f, "manuscript");
  const p = await b.edit(1, "争议依据");
  const ref: MaterialReference = {
    ...b.target,
    snapshotId: p.snapshotId,
    purpose: "dispute",
    referenceId: uuid()
  };
  expect(await f.tx(b.w, (tx) => tx.materials.protectSnapshot(ref))).toBe(true);
  let released: Promise<unknown> | undefined;
  const replay = f.tx(b.w, async (tx) => {
    expect(await tx.materials.protectSnapshot(ref)).toBe(true);
    released = f.tx(b.w, (other) => other.materials.releaseSnapshot(ref)).catch((error: unknown) => error);
    const until = Date.now() + 3000;
    let blocked = false;
    do {
      const [row] = await f.appSql<{ waiting: boolean }[]>`SELECT EXISTS(SELECT FROM pg_stat_activity
  WHERE datname=current_database() AND usename=current_user AND wait_event_type='Lock'
   AND lower(query) LIKE '%material_snapshots%' AND cardinality(pg_blocking_pids(pid))>0) AS waiting`;
      blocked = row?.waiting === true;
      if (!blocked && Date.now() > until) throw new Error("解除方未等待原件锁");
      if (!blocked) await new Promise((resolve) => setTimeout(resolve, 10));
    } while (!blocked);
    return tx.materials.protectSnapshot(ref);
  });
  const seen = await replay.catch((error: unknown) => error);
  expect([seen, await released]).toEqual([true, true]);
  expect(await f.tx(b.w, (tx) => tx.materials.readReference(ref))).toBeNull();
});

it("阶段点先过期，后续原样同步使活动版本推进，旧原件仍可回收", async () => {
  const b = await historyBook(f, "manuscript");
  const p = await b.edit(1, "同一文字");
  clock.move(day * 31);
  expect(await b.sweep()).toEqual({ points: 2, snapshots: 1 });
  expect(await b.read(p.snapshotId)).not.toBeNull();
  expect((await b.write("manuscript", 2, "同一文字")).status).toBe(200);
  expect(await b.list()).toEqual([]);
  expect(await b.sweep()).toEqual({ points: 0, snapshots: 1 });
  expect(await b.read(p.snapshotId)).toBeNull();
  expect(await f.tx(b.w, (tx) => tx.chapters.lockChapterForDraftWrite(b.ids.manuscript))).toMatchObject({
    draftRevision: 3,
    draftContentTemp: "同一文字"
  });
});
it("同一原件跨清理批次，后一批仍持有引用，批次重入不会多删", async () => {
  const b = await historyBook(f, "outline");
  const old = await b.edit(1, "首份");
  await f.appSql.begin(async (tx) => {
    await tx`select set_config('app.tenant_id',${b.w.tenantId},true),set_config('app.user_id',${b.w.userId},true)`;
    await tx`insert into material_stages(id,tenant_id,user_id,project_id,kind,material_id,edit_day,created_at,snapshot_id,operation)
 select gen_random_uuid(),tenant_id,user_id,project_id,kind,material_id,edit_day,created_at+g*interval '15 minutes',snapshot_id,'checkpoint'
 from material_stages cross join generate_series(1,130) g where id=${old.id}`;
  });
  clock.move(3 * day);
  const current = await b.edit(2, "仍活动");
  clock.move(35 * day);
  expect(await b.sweep()).toEqual({ points: 128, snapshots: 1 });
  expect(await b.read(old.snapshotId)).not.toBeNull();
  expect(await b.sweep()).toEqual({ points: 6, snapshots: 1 });
  expect(await b.read(old.snapshotId)).toBeNull();
  expect(await b.read(current.snapshotId)).not.toBeNull();
  expect(await b.sweep()).toEqual({ points: 0, snapshots: 0 });
});
