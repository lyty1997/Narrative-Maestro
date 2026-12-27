/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：验证 Writer 新生成矩阵、精确规则、点击竞态与不可替换的幂等请求。
 */

import { describe, expect, it, vi } from "vitest";
import { ChapterGenerateRequestSchema } from "@narrative-maestro/shared";

import { parseIdempotencyKey } from "../../apps/web/src/api/idempotency.ts";
import {
  deriveWriterAction,
  prepareWriterOperation,
  requireWriterOperation,
  type WriterActionSource
} from "../../apps/web/src/features/writer/action.ts";
import {
  CHAPTER,
  OTHER,
  PROJECT,
  RULE,
  SHA,
  VOLUME,
  writerChapter,
  writerRule,
  writerSource,
  writerOperation
} from "../helpers/writer-fixture.ts";

describe("#240 Writer 点击准入", () => {
  it("第4章位置的安排确认给第18章后，只有第18章能生成", () => {
    const original = writerSource(writerChapter({ chapter_number: 18 }));
    const plan = { project_id: PROJECT, chapter_id: CHAPTER, match: "confirmed", rule: writerRule() };
    const view = deriveWriterAction({ ...original, plan });
    expect(view).toMatchObject({ kind: "ready", basis: { chapterNumber: 18, ruleId: RULE } });
    expect(prepareWriterOperation(view, { ...original, plan: { ...plan, match: "position" } }).kind).toBe(
      "blocked"
    );
    for (const wrong of [
      { ...plan, chapter_id: OTHER },
      { ...plan, project_id: OTHER },
      { ...plan, match: null, rule: null },
      { ...plan, rule: writerRule({ project_id: OTHER }) }
    ]) {
      expect(deriveWriterAction({ ...writerSource(), plan: wrong }).kind).toBe("unavailable");
    }
  });
  it.each([
    ["BACKLOG", null],
    ["DRAFTING", "paused"],
    ["REVISING", null]
  ] as const)("%s 保存手稿后新旧按钮均不能生成", (status, draft_substate) => {
    const source = writerSource(writerChapter({ status, draft_substate }));
    const stale = deriveWriterAction(source);
    expect(stale.kind).toBe("ready");
    const saved = writerSource(
      writerChapter({ status, draft_substate, has_unpublished_draft: true, draft_revision: 2 })
    );
    expect(deriveWriterAction(saved)).toEqual({ kind: "hidden" });
    expect(prepareWriterOperation(stale, saved).kind).toBe("blocked");
  });
  it.each([
    ["BACKLOG", null, "生成章节"],
    ["REVISING", null, "按本章安排重新生成"],
    ["DRAFTING", "paused", "重新生成"]
  ] as const)("%s.%s 每次显式点击产生新的完整操作", (status, draft_substate, label) => {
    const source = writerSource(writerChapter({ status, draft_substate }));
    const view = deriveWriterAction(source);
    expect(view).toMatchObject({ kind: "ready", label });
    const start = () => {
      const next = prepareWriterOperation(view, source);
      if (next.kind !== "start") throw new Error("应允许生成");
      return requireWriterOperation(next.operation);
    };
    const first = start();
    const second = start();
    expect(first).toMatchObject({ projectId: PROJECT, chapterId: CHAPTER });
    expect(first.identity.idempotencyKey).toMatch(/^chapter\.generate:/u);
    expect(parseIdempotencyKey(first.identity.idempotencyKey)).toBe(first.identity.idempotencyKey);
    expect(first.identity.traceId).toMatch(
      /^[a-f0-9]{8}-[a-f0-9]{4}-7[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/u
    );
    expect(first.identity.traceId).not.toBe(second.identity.traceId);
    expect(first.identity.idempotencyKey).not.toBe(second.identity.idempotencyKey);
    const expected = { chapter_revision: 2, rule_id: RULE, rule_revision: 7, model_override: null };
    expect(first.body).toEqual(expected);
    expect(ChapterGenerateRequestSchema.parse(first.body)).toEqual(expected);
    expect(second.body).toEqual(expected);
    for (const value of [first, first.identity, first.body]) expect(Object.isFrozen(value)).toBe(true);
  });

  it.each([
    ["DRAFTING", "streaming", "streaming"],
    ["DRAFTING", "done", "hidden"],
    ["REVIEWING", "done", "hidden"],
    ["USER_REVIEW", null, "hidden"],
    ["APPROVED", "done", "hidden"],
    ["BLOCKED", null, "hidden"],
    ["unknown", null, "unavailable"],
    ["DRAFTING", "future", "unavailable"],
    ["DRAFTING", null, "unavailable"],
    ["REVISING", "paused", "unavailable"],
    ["BACKLOG", "done", "unavailable"]
  ] as const)("%s.%s 禁止生成", (status, draft_substate, kind) => {
    const source = {
      ...writerSource(),
      chapter: {
        ...writerChapter(),
        status,
        draft_substate,
        ...(status === "REVIEWING" ? { auto_review: { status: "legacy_unresolved" } } : {})
      }
    };
    const action = deriveWriterAction(source);
    expect(action.kind).toBe(kind);
    expect(prepareWriterOperation(action, source).kind).toBe("blocked");
  });

  it("无权威章节、错误路由或正文模式均拒绝，不能用 retained 内容授权", () => {
    const source = writerSource();
    for (const change of [
      { interactive: false },
      { chapterId: OTHER },
      { projectId: OTHER },
      { chapter: null },
      { chapter: writerChapter({ revision: 0 }) },
      { chapter: writerChapter({ git_ref: SHA, content_markdown: "禁止正文模式" }) }
    ]) {
      const current = { ...source, ...change };
      expect(deriveWriterAction(current).kind).toBe("unavailable");
      expect(prepareWriterOperation(deriveWriterAction(source), current).kind).toBe("blocked");
    }
  });

  it("位置匹配仍只认唯一同项目、同卷、同章节号且细纲非空的安排", () => {
    for (const rule of [
      undefined,
      [],
      null,
      [writerRule(), writerRule({ id: OTHER })],
      writerRule({ detailed_outline: "  \u3000\n" }),
      writerRule({ detailed_outline: "" }),
      writerRule({ volume_id: OTHER }),
      writerRule({ project_id: OTHER }),
      writerRule({ chapter_number: 3 }),
      writerRule({ revision: 0 }),
      writerRule({ id: "unknown" })
    ]) {
      const current = { ...writerSource(), plan: { ...writerSource().plan, rule } };
      const view = deriveWriterAction(current);
      expect(view.kind).toBe("unavailable");
      expect(prepareWriterOperation(view, current).kind).toBe("blocked");
    }
  });

  it("渲染后点击前重读，任一基线变化都不生成替换请求", () => {
    const view = deriveWriterAction(writerSource());
    const cases: WriterActionSource[] = [
      { ...writerSource(writerChapter({ id: OTHER })), chapterId: OTHER },
      {
        ...writerSource(writerChapter({ project_id: OTHER }), writerRule({ project_id: OTHER })),
        projectId: OTHER
      },
      writerSource(writerChapter({ revision: 3 })),
      writerSource(writerChapter({ status: "REVISING" })),
      writerSource(writerChapter({ git_ref: SHA })),
      writerSource(writerChapter({ status: "DRAFTING", draft_substate: "streaming" })),
      writerSource(writerChapter({ volume_id: OTHER }), writerRule({ volume_id: OTHER })),
      writerSource(writerChapter({ chapter_number: 2 }), writerRule({ chapter_number: 2 })),
      writerSource(writerChapter(), writerRule({ id: OTHER })),
      writerSource(writerChapter(), writerRule({ revision: 6 })),
      writerSource(writerChapter(), writerRule({ revision: 8 })),
      { ...writerSource(), plan: undefined }
    ];
    for (const current of cases) expect(prepareWriterOperation(view, current).kind).toBe("blocked");
  });

  it("旧的禁用视图不能借用刷新后的规则自动发起生成", () => {
    const unavailable = deriveWriterAction({ ...writerSource(), plan: undefined });
    expect(prepareWriterOperation(unavailable, writerSource())).toEqual({
      kind: "blocked",
      reason: "unavailable"
    });
    const ready = deriveWriterAction(writerSource());
    if (ready.kind !== "ready") throw new Error("应允许生成");
    expect(Object.isFrozen(ready.basis)).toBe(true);
    // 不参与请求的显示字段不影响章节与规则的身份。
    expect(
      prepareWriterOperation(ready, writerSource(writerChapter({ updated_at: "2026-08-01T00:03:00Z" }))).kind
    ).toBe("start");
  });

  it("点击后的查询变化不替换任何字段，同键换 body 或章节在出站前拒绝", () => {
    const source = writerSource();
    const next = prepareWriterOperation(deriveWriterAction(source), source);
    if (next.kind !== "start") throw new Error("应允许生成");
    const operation = next.operation;
    source.chapter.revision++;
    source.plan.rule = writerRule({ revision: 8 });
    const replay = requireWriterOperation(operation);
    expect(replay.body).toEqual({
      chapter_revision: 2,
      rule_id: RULE,
      rule_revision: 7,
      model_override: null
    });
    expect(replay).toBe(operation);
    expect(() => requireWriterOperation({ ...operation, chapterId: OTHER })).toThrow();
    expect(() =>
      requireWriterOperation(
        Object.freeze({ ...operation, body: Object.freeze({ ...operation.body, rule_revision: 8 }) })
      )
    ).toThrow();
    expect(() => requireWriterOperation({ ...writerOperation(), identity: operation.identity })).toThrow();
  });

  it("新操作在本地完成，不访问网络", () => {
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);
    try {
      const op = writerOperation(writerChapter({ volume_id: VOLUME }));
      expect(requireWriterOperation(op)).toBe(op);
      expect(fetch).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
