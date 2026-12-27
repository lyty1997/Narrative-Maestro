/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：核实三类准确原件、来源、操作前保护和跨作者回读边界。
 */

import { PgMaterialHistory } from "../../packages/core/src/repositories/pg/material-history.ts";
import { manuscriptCopy, planCopy } from "../../packages/core/src/services/material-snapshot.ts";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { createUuidV7 as uuid } from "@narrative-maestro/shared";
import { openAuthorFixture, type AuthorFixture } from "./author-fixture.ts";
import { materialBook, kinds, manualKey, idOf, listing, originalText } from "./material-book.ts";

let f: AuthorFixture;
beforeAll(async () => {
  f = await openAuthorFixture();
  return f.close;
});
describe("长期保留作者选定的原件", () => {
  it("旧快照保留大写会话，重用时只允许同一 UUID 的拼写差异", async () => {
    const x = await materialBook(f);
    const id = x.ids.manuscript;
    const session = "018F0000-ABCD-7000-8000-00000000FACE";
    await f.sql`update chapters set draft_content_temp='Ab',draft_session_id=${session},draft_revision=2,
      draft_updated_at=now(),draft_base_chapter_revision=1 where id=${id}`;
    const row = await f.tx(x.w, (tx) => tx.chapters.findChapterById(id));
    if (!row) throw new Error("缺少工作稿");
    const retain = (draftSessionId: string, content: string) =>
      f.tx(x.w, (tx) => {
        const copy = manuscriptCopy(row);
        if (copy.original.kind !== "manuscript") throw new Error("工作稿类型不符");
        return tx.materials.retain({
          ...x.w,
          ...copy,
          original: { ...copy.original, draftSessionId, content },
          operation: "manual",
          name: null,
          traceId: uuid()
        });
      });
    const legacy = await retain(session, "Ab");
    expect((await retain(session.replace("FACE", "Face"), "Ab")).snapshotId).toBe(legacy.snapshotId);
    expect(await x.keep("manuscript", 2)).toMatchObject({
      status: 201,
      body: { data: { snapshot_id: legacy.snapshotId } }
    });
    await expect(retain(uuid(), "Ab")).rejects.toThrow("原件或来源不一致");
    await expect(retain(session.toLowerCase(), "ab")).rejects.toThrow("原件或来源不一致");
    expect(await x.get("manuscript", "/" + legacy.id)).toMatchObject({
      body: { data: { original: { draft_session_id: session, content: "Ab" } } }
    });
  });

  it.each(kinds)("%s 主动留稿、清空前保全、再改写后均能按身份找回原文", async (kind) => {
    const x = await materialBook(f);
    const draft = kind === "manuscript";
    if (draft) expect((await x.write(kind, 1, originalText)).status).toBe(200);
    const revision = draft ? 2 : 1;
    const key = manualKey();
    const first = await x.keep(kind, revision, key, "开头");
    expect(first).toMatchObject({
      status: 201,
      cache: "no-store",
      body: {
        data: {
          kind,
          material_id: x.ids[kind],
          revision,
          operation: "manual",
          name: "开头",
          restorable: true
        }
      }
    });
    expect(JSON.stringify(first.body)).not.toContain("留白");
    const id = idOf(first.body);
    expect((await x.write(kind, revision, "")).status).toBe(200);
    expect((await x.keep(kind, revision, key, "开头")).body).toMatchObject({
      data: z.object({ data: z.unknown() }).parse(first.body).data
    });
    expect(await x.keep(kind, revision, key, "改名")).toMatchObject({
      status: 409,
      body: { error_code: "request.idempotency_conflict" }
    });
    expect((await x.keep(kind, revision)).status).toBe(409);
    const blank = await x.keep(kind, revision + 1);
    expect(blank.status).toBe(201);
    expect((await x.write(kind, revision + 1, "新字")).status).toBe(200);
    const history = await x.get(kind);
    expect(history).toMatchObject({ status: 200, cache: "no-store" });
    expect(JSON.stringify(history.body)).not.toContain("留白");
    const entries = listing(history.body).data;
    const old = entries.find((v) => v.id === id);
    const saved = entries.find((v) => v.operation === "before_replace");
    if (!saved?.snapshot_id) throw new Error("缺少清空前原件");
    expect(saved.snapshot_id).toEqual(old?.snapshot_id);
    expect(saved.id).not.toBe(id);
    const field = draft ? "content" : kind === "outline" ? "body" : "detailed_outline";
    const original = draft
      ? {
          chapter_id: x.ids.manuscript,
          draft_revision: 2,
          draft_session_id: x.session,
          draft_base_chapter_revision: 1,
          draft_base_git_ref: null
        }
      : kind === "outline"
        ? { title: "渡口", metadata: { old: ["留白", 0] } }
        : {
            writing_constraints: { pov: "first" },
            hook_design: {
              ending_hook: "暗号",
              author_intents: [{ id: x.w.volume, kind: "suspense", summary: "留白" }]
            }
          };
    for (const point of [id, saved.id]) {
      expect(await x.get(kind, "/" + point)).toMatchObject({
        status: 200,
        cache: "no-store",
        body: {
          data: {
            original: { ...original, [field]: originalText },
            source_ranges: [{ start: 0, end: Array.from(originalText).length }]
          }
        }
      });
    }
    expect(await x.get(kind, "/" + idOf(blank.body))).toMatchObject({
      status: 200,
      body: { data: { original: { [field]: "" }, source_ranges: [] } }
    });
    const other = await f.author();
    expect(await f.request(other, x.path(kind) + "/" + id)).toMatchObject({ status: 404, cache: "no-store" });
    expect((await x.get(draft ? "outline" : "manuscript", "/" + id)).status).toBe(404);
  });

  it("仅有正式版时按固定版本读取，手写空稿优先于当前正文，过期请求逐层拒绝", async () => {
    const x = await materialBook(f),
      id = x.ids.manuscript;
    expect((await x.keep("manuscript", 1)).status).toBe(400);
    const sha = "a".repeat(40),
      version = uuid();
    await f.sql`update chapters set git_ref=${sha},revision=2 where id=${id}`;
    const save = (body: unknown, key = manualKey()) => f.request(x.w, x.path("manuscript"), body, key);
    const body = { chapter_revision: 2, draft_revision: 1, git_ref: sha };
    expect((await save(body)).status).toBe(400);
    await f.sql`insert into chapter_versions(id,tenant_id,project_id,chapter_id,git_ref,source,created_by_user_id)
   values(${version},${x.w.tenantId},${x.w.project},${id},${sha},'author',${x.w.userId})`;
    const location = x.w.project + ":chapters/v01/ch001.md:" + sha;
    f.files.set(location, originalText);
    const first = await save(body);
    expect(first.status).toBe(201);
    for (const [bad, code] of [
      [{ draft_revision: 2, chapter_revision: 1, git_ref: null }, "chapter.draft_revision_conflict"],
      [{ chapter_revision: 1, git_ref: null }, "chapter.revision_conflict"],
      [{ git_ref: null }, "chapter.git_ref_conflict"]
    ] as const)
      expect(await save({ ...body, ...bad })).toMatchObject({ status: 409, body: { error_code: code } });
    for (const fields of [
      { name: "  " },
      { user_id: x.w.userId },
      { source_ranges: [] },
      { content: "假原文" },
      { operation: "before_replace" }
    ]) {
      expect((await save({ ...body, ...fields })).status).toBe(400);
    }
    expect((await save(body, "material.confirm:" + uuid())).status).toBe(400);
    expect(
      (
        await f.request(
          x.w,
          x.chapterPath + "/draft",
          {
            draft_revision: 1,
            chapter_revision: 2,
            base_git_ref: sha,
            draft_content_temp: "",
            draft_session_id: x.session,
            client_updated_at: new Date().toISOString()
          },
          undefined,
          "PATCH"
        )
      ).status
    ).toBe(200);
    const blank = await save({ ...body, draft_revision: 2 });
    expect(await x.get("manuscript", "/" + idOf(blank.body))).toMatchObject({
      body: { data: { original: { content: "", has_unpublished_draft: true, version_id: version } } }
    });
    await f.sql`update chapters set git_ref=${"b".repeat(40)},revision=3 where id=${id}`;
    const historical = () => x.get("manuscript", "/" + idOf(first.body));
    expect(await historical()).toMatchObject({
      body: {
        data: {
          original: {
            content: originalText,
            has_unpublished_draft: false,
            git_ref: sha,
            version_id: version
          },
          source_ranges: [{ source: "unknown" }]
        }
      }
    });
    f.files.delete(location);
    expect(await historical()).toMatchObject({
      status: 404,
      body: { error_code: "gitea.version_not_found" }
    });
  });
  it("原件与留稿点之间失败回滚。留稿完成后中断替换也不得清空原作者文字", async () => {
    const x = await materialBook(f);
    // 模拟升级前已有编辑版本，确保失败事务需要新建原件，不能命中创建日已有的收尾。
    await f.sql`update rules set revision=revision+1,detailed_outline='新安排' where id=${x.ids.chapter_plan}`;
    const before = await f.tx(x.w, (tx) => tx.rules.findRuleById(x.ids.chapter_plan));
    if (!before) throw new Error("缺少安排");
    const copy = planCopy(before);
    const read = () =>
      f.tx(x.w, (tx) =>
        tx.materials.listHistory(
          { projectId: x.w.project, materialId: before.id, kind: "chapter_plan" },
          { limit: 20 }
        )
      );
    const start = await read();
    let attempted: string | null = null;
    await expect(
      f.tx(x.w, async (tx) => {
        const one = await tx.materials.retain({
          ...x.w,
          ...copy,
          operation: "before_replace",
          traceId: null,
          name: null
        });
        attempted = one.snapshotId;
        await tx.materials.retain({ ...x.w, ...copy, operation: "manual", traceId: null, name: null });
      })
    ).rejects.toThrow();
    expect(attempted).toBeTruthy();
    const failedId = z.guid().parse(attempted);
    expect(
      await f.tx(x.w, (tx) =>
        tx.materials.readSnapshot(
          { projectId: x.w.project, materialId: before.id, kind: "chapter_plan" },
          failedId
        )
      )
    ).toBeNull();
    expect(await read()).toEqual(start);
    // findEntry 在写入留稿点后、提交前核实该记录。
    const fail = vi
      .spyOn(PgMaterialHistory.prototype, "findEntry")
      .mockRejectedValueOnce(new Error("模拟操作未提交"));
    try {
      expect((await x.write("chapter_plan", before.revision, "")).status).toBe(500);
      expect(fail).toHaveBeenCalledTimes(1);
    } finally {
      fail.mockRestore();
    }
    expect(await read()).toEqual(start);
    expect(await f.tx(x.w, (tx) => tx.rules.findRuleById(before.id))).toEqual(before);
    expect((await x.keep("chapter_plan", before.revision)).status).toBe(201);
  });
  it("同稿异键留下两个决定，同文异源不能合并。丢弃与重放只保留一次准确原件", async () => {
    const x = await materialBook(f);
    const text = "门🔑后",
      id = x.ids.manuscript;
    expect((await x.write("manuscript", 1, text)).status).toBe(200);
    const pair = await Promise.all([x.keep("manuscript", 2), x.keep("manuscript", 2)]);
    expect(pair.map((r) => r.status)).toEqual([201, 201]);
    const [a, b] = pair.map(
      (res) => z.object({ data: z.object({ id: z.guid(), snapshot_id: z.guid() }) }).parse(res.body).data
    );
    if (!a || !b) throw new Error("缺少并发回执");
    expect(a.id).not.toBe(b.id);
    expect(a.snapshot_id).toBe(b.snapshot_id);
    const source = uuid();
    const ranges = [
      { source: "author", start: 0, end: 1 },
      { source: "external_cli", start: 1, end: 2, sourceId: source, sourceStart: 10 },
      { source: "author", start: 2, end: 3 }
    ];
    await f.sql`update chapters set draft_revision=3,draft_sources=${JSON.stringify(ranges)}::jsonb where id=${id}`;
    const c = await x.keep("manuscript", 3);
    expect(c.status).toBe(201);
    const key = "chapter.draft.discard:" + uuid();
    const discard = () => f.request(x.w, x.chapterPath + "/draft/discard", { draft_revision: 3 }, key);
    expect((await discard()).status).toBe(200);
    expect((await discard()).status).toBe(200);
    const list = listing((await x.get("manuscript")).body).data;
    expect(list.filter((i) => i.operation === "before_discard")).toHaveLength(1);
    const d = list.find((i) => i.operation === "before_discard");
    if (!d) throw new Error("缺少丢弃前原件");
    expect(d.snapshot_id).not.toBe(a.snapshot_id);
    expect(d.snapshot_id).toEqual(list.find((i) => i.id === idOf(c.body))?.snapshot_id);
    expect(await x.get("manuscript", "/" + d.id)).toMatchObject({
      body: {
        data: {
          original: { content: text, draft_revision: 3 },
          source_ranges: [
            ranges[0],
            { source: "external_cli", start: 1, end: 2, source_id: source, source_start: 10 },
            ranges[2]
          ]
        }
      }
    });
    expect(await x.get("manuscript", "/" + a.id)).toMatchObject({
      body: { data: { source_ranges: [{ start: 0, end: 3, source: "author" }] } }
    });
    expect(await f.request(x.w, x.chapterPath + "/draft")).toMatchObject({
      body: { data: { has_unpublished_draft: false, draft_revision: 4 } }
    });
  });
  it("混合清单分页不会把确认和普通留稿混同，跨材料、同租户错误用户及删除后重放均拒绝", async () => {
    const x = await materialBook(f),
      plan = x.ids.chapter_plan;
    const confirmed = await f.request(
      x.w,
      x.path("chapter_plan").replace("/versions", "/confirmations"),
      { chapter_id: x.ids.manuscript, chapter_revision: 1, revision: 1 },
      "material.confirm:" + uuid()
    );
    expect(confirmed.status).toBe(201);
    const key = manualKey();
    const v = await x.keep("chapter_plan", 1, key);
    const first = listing((await x.get("chapter_plan", "?limit=1")).body);
    expect(first.data).toMatchObject([{ operation: "manual", id: idOf(v.body) }]);
    if (!first.page.next_cursor) throw new Error("缺少历史游标");
    const next = "?limit=1&cursor=" + encodeURIComponent(first.page.next_cursor);
    expect(await x.get("chapter_plan", next)).toMatchObject({
      body: { data: [{ id: idOf(confirmed.body), operation: "link" }] }
    });
    expect((await x.get("outline", next)).status).toBe(400);
    const target = { kind: "chapter_plan" as const, projectId: x.w.project, materialId: plan };
    expect(
      await f.tx({ ...x.w, userId: uuid() }, (tx) => tx.materials.findEntry(target, idOf(v.body)))
    ).toBeNull();
    await f.sql`update rules set deleted_at=now() where id=${plan}`;
    expect((await x.keep("chapter_plan", 1, key)).status).toBe(404);
    expect((await x.get("chapter_plan", "/" + idOf(v.body))).status).toBe(404);
  });

  it("拒绝缺少出处的 AI 标记、越界与范围空洞，不允许旧稿同版本替换来源", async () => {
    const x = await materialBook(f);
    expect((await x.write("manuscript", 1, "门🔑后")).status).toBe(200);
    const id = x.ids.manuscript;
    const kept = await x.keep("manuscript", 2);
    const target = { projectId: x.w.project, materialId: id, kind: "manuscript" as const };
    const snapshotId = z.object({ data: z.object({ snapshot_id: z.guid() }) }).parse(kept.body)
      .data.snapshot_id;
    const original = await f.tx(x.w, (tx) => tx.materials.readSnapshot(target, snapshotId));
    if (!original) throw new Error("原件丢失");
    await expect(
      f.tx(x.w, (tx) =>
        tx.materials.retain({
          ...x.w,
          ...original,
          sourceRanges: [{ source: "unknown", start: 0, end: 3 }],
          operation: "manual",
          traceId: uuid(),
          name: null
        })
      )
    ).rejects.toThrow("原件或来源不一致");
    for (const ranges of [
      [{ source: "author", start: 0, end: 4 }],
      [
        { source: "author", start: 0, end: 1 },
        { source: "unknown", start: 2, end: 3 }
      ],
      [{ source: "writer", start: 0, end: 3 }],
      [{ source: "author", start: 0, end: 3, sourceId: uuid() }],
      [{ source: "external_cli", start: 0, end: 3, sourceId: uuid(), sourceStart: -1 }]
    ])
      await expect(
        f.sql`update chapters set draft_sources=${JSON.stringify(ranges)}::jsonb where id=${id}`
      ).rejects.toMatchObject({ code: "23514" });
  });
});
