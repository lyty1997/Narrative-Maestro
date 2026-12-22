/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：验证三种来源、审核状态、历史标记和路由归属的只读投影。
 */

import { readFileSync } from "node:fs";
import { ChapterResourceSchema, type AutoReviewSource } from "@narrative-maestro/shared";
import { describe, expect, it } from "vitest";
import { toAutoReviewState } from "../../apps/web/src/features/auto-review/state.ts";
import {
  CHAPTER,
  EVENT,
  OTHER,
  PROJECT,
  TASK,
  writerChapter,
  writerReviewed,
  writerReviewing
} from "../helpers/writer-fixture.ts";

const route = { projectId: PROJECT, chapterId: CHAPTER };
const invalid = { kind: "invalid", canStartReview: false };
const identity = { source: "writer_generated", request_id: OTHER };
const queued = { ...identity, status: "queued" };
const running = { ...identity, status: "running", task_id: TASK };
const failed = { ...running, status: "failed", error_code: "system.unknown", params: { attempt: 2 } };
const withSummary = (auto_review: unknown) => ({ ...writerReviewing(), auto_review });

describe("#248 自动审核只读投影", () => {
  describe.each([
    ["writer_generated", "章节生成"],
    ["author_publish", "保存正式版"],
    ["chapter_revert", "恢复旧版"]
  ] as const satisfies readonly (readonly [AutoReviewSource, string])[])("%s 来源", (source, sourceLabel) => {
    it.each(["queued", "running", "retrying", "failed"] as const)("%s 只暴露该阶段字段", (kind) => {
      const raw = withSummary({
        ...(kind === "queued" ? queued : kind === "failed" ? failed : running),
        status: kind,
        source
      });
      const parsed = ChapterResourceSchema.parse(raw);
      const state = toAutoReviewState(route, parsed);
      expect(state).toStrictEqual({
        kind,
        source,
        sourceLabel,
        requestId: OTHER,
        canStartReview: false,
        ...(kind === "queued" ? {} : { taskId: TASK }),
        ...(kind === "failed" ? { errorCode: "system.unknown", params: { attempt: 2 } } : {})
      });
      expect(Object.isFrozen(state)).toBe(true);
      expect(state).not.toHaveProperty("traceId");
      expect(state).not.toHaveProperty("trace_id");
    });
  });

  it.each(["BACKLOG", "DRAFTING", "REVISING", "USER_REVIEW", "APPROVED", "BLOCKED"] as const)(
    "%s 交还章节路由，保留原始对象且不允许残留自动审核摘要",
    (status) => {
      const chapter =
        status === "USER_REVIEW"
          ? writerReviewed()
          : writerChapter({ status, draft_substate: status === "DRAFTING" ? "streaming" : null });
      const before = structuredClone(chapter);
      expect(toAutoReviewState(route, chapter)).toStrictEqual({ kind: "hidden", canStartReview: false });
      expect(chapter).toStrictEqual(before);
      expect(Object.isFrozen(chapter)).toBe(false);
      expect(toAutoReviewState(route, { ...chapter, auto_review: queued })).toStrictEqual(invalid);
    }
  );

  it("历史标记只有一种合法形状，不虚构请求或任务", () => {
    expect(toAutoReviewState(route, withSummary({ status: "legacy_unresolved" }))).toStrictEqual({
      kind: "legacy_unresolved",
      canStartReview: false
    });
  });

  it.each([
    undefined,
    null,
    {},
    { status: "legacy_unresolved", request_id: OTHER },
    { ...queued, status: "waiting" },
    { status: "queued", source: "writer_generated" },
    { status: "queued", request_id: OTHER },
    { ...identity, status: "running" },
    { ...identity, status: "retrying" },
    { ...queued, request_id: "not-a-request" },
    { ...queued, source: "manual" },
    { ...queued, task_id: TASK },
    { ...queued, error_code: "system.unknown" },
    { ...queued, params: {} },
    { ...running, trace_id: EVENT },
    { ...running, params: {} },
    { ...running, task_id: null },
    { ...running, status: "retrying", error_code: "system.unknown" },
    { ...running, status: "retrying", task_id: "x" },
    { ...failed, error_code: "future.error" },
    { ...failed, params: { attempt: [1] } },
    { ...failed, params: null },
    { ...failed, params: { bad: Infinity } },
    { ...failed, trace_id: EVENT }
  ])("非法摘要 %# 与共享校验同时拒绝", (summary) => {
    const raw = withSummary(summary);
    expect(ChapterResourceSchema.safeParse(raw).success).toBe(false);
    expect(toAutoReviewState(route, raw)).toStrictEqual(invalid);
  });

  it.each(["task_id", "request_id", "params", "error_code", "status", "source"])(
    "failed 缺 %s 关闭动作",
    (key) => {
      const sample = { ...failed };
      Reflect.deleteProperty(sample, key);
      expect(toAutoReviewState(route, withSummary(sample))).toStrictEqual(invalid);
    }
  );

  it.each([
    null,
    { ...writerChapter(), status: "UNKNOWN" },
    { ...writerChapter(), auto_review: undefined },
    { ...writerReviewing(), id: EVENT },
    { ...writerReviewing(), project_id: EVENT },
    { ...writerReviewing(), draft_substate: "paused" }
  ])("非法外层或路由身份 %# 拒绝", (chapter) => {
    expect(toAutoReviewState(route, chapter)).toStrictEqual(invalid);
  });

  it("同一审核请求按规范化身份进入观察，来源仍来自已校验的响应", () => {
    const view = toAutoReviewState(
      route,
      withSummary({ ...running, request_id: OTHER.toUpperCase(), task_id: TASK.toUpperCase() })
    );
    expect(view).toMatchObject({ kind: "running", requestId: OTHER, taskId: TASK });
  });

  it("错误参数使用独立的只读标量快照", () => {
    const params = { count: 3, enabled: false, option: null, reason: "busy" };
    const view = toAutoReviewState(route, withSummary({ ...failed, params }));
    params.count = 100;
    expect(view.kind).toBe("failed");
    if (view.kind !== "failed") throw new Error("缺少失败投影");
    expect(view.params).toStrictEqual({ count: 3, enabled: false, option: null, reason: "busy" });
    expect(Object.isFrozen(view.params)).toBe(true);
    expect(Reflect.set(view.params, "added", true)).toBe(false);
  });

  it("纯投影只依赖共享合同，不读写传输、任务与报告", () => {
    const source = readFileSync("apps/web/src/features/auto-review/state.ts", "utf8");
    expect([...source.matchAll(/from "([^"]+)"/gu)].map((m) => m[1])).toEqual(["@narrative-maestro/shared"]);
    expect(source).not.toMatch(
      /fetch\b|setInterval|setTimeout|QueryClient|zustand|idempotency|decision|latest_review|trace_id|traceId/iu
    );
  });
});
