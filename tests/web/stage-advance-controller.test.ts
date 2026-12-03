/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：验证阶段决策身份、结果未知、显式重试与卸载交接的不变量。
 */

import { ERROR_HTTP_STATUS, ProjectResourceSchema, type ErrorCode } from "@narrative-maestro/shared";
import { afterEach, describe, expect, it, vi } from "vitest";

import { ApiError } from "../../apps/web/src/api/client.ts";
import { parseIdempotencyKey } from "../../apps/web/src/api/idempotency.ts";
import {
  createStageAdvanceController,
  STAGE_PROJECT_READ_TIMEOUT_MS,
  type StageAdvancePorts
} from "../../apps/web/src/features/director/stage-advance-controller.ts";

function id(n: number): string {
  return `018f0000-0000-7000-8000-${String(n).padStart(12, "0")}`;
}

const project = ProjectResourceSchema.parse({
  id: id(50),
  title: "航海",
  template_id: "xuanhuan",
  status: "INSPIRATION",
  guidance_level: "balanced",
  auto_advance: true,
  git_repo_ready: true,
  model_preferences: {},
  style_config: {},
  monthly_cost_limit_microunits: 30_000_000,
  currency: "CNY",
  created_at: "2026-12-01T00:00:00Z",
  updated_at: "2026-12-01T00:00:00Z"
});
const outline = { ...project, status: "OUTLINE" as const };
afterEach(() => vi.useRealTimers());

function error(errorCode: ErrorCode): ApiError {
  return new ApiError({
    errorCode,
    params: {},
    httpStatus: ERROR_HTTP_STATUS[errorCode],
    requestId: id(1),
    traceId: id(2)
  });
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((done, fail) => {
    resolve = done;
    reject = fail;
  });
  return { promise, resolve, reject };
}

function fixture(overrides: Partial<StageAdvancePorts> = {}) {
  let next = 0;
  const submit = vi.fn<StageAdvancePorts["submit"]>(() => Promise.resolve());
  const read = vi.fn<StageAdvancePorts["read"]>(() => Promise.resolve(outline));
  const handoff = vi.fn();
  const confirmed = vi.fn();
  const invalidateList = vi.fn();
  const controller = createStageAdvanceController(
    { isActive: () => true, submit, read, handoff, confirmed, invalidateList, ...overrides },
    {
      decisionId: () => id(++next),
      key: () => parseIdempotencyKey(`project.stage.advance:${id(100 + next)}`),
      traceId: () => id(200 + next)
    }
  );
  return { controller, submit, read, handoff };
}

describe("阶段决策控制器", () => {
  it("没有权威前置条件不创建决策；重复点击只发送同一次命令", async () => {
    const post = deferred<undefined>();
    const submit = vi.fn<StageAdvancePorts["submit"]>(() => post.promise);
    const { controller, read } = fixture({ submit });
    await controller.start(false);
    expect(submit).not.toHaveBeenCalled();
    const first = controller.start(true);
    const second = controller.start(true);
    expect(second).toBe(first);
    expect(submit).toHaveBeenCalledTimes(1);
    expect(controller.getSnapshot().operation).toMatchObject({
      body: { from_status: "INSPIRATION", to_status: "OUTLINE", user_decision_id: id(1) },
      key: `project.stage.advance:${id(101)}`,
      traceId: id(201)
    });
    post.resolve(undefined);
    await first;
    expect(read).toHaveBeenCalledTimes(1);
    expect(controller.getSnapshot()).toMatchObject({ phase: "reached", confirmed: true });
    await controller.start(true);
    expect(submit).toHaveBeenCalledTimes(1);
  });

  it("断线后读到已推进，只确认当前阶段，绝不再 POST 或声称原请求成功", async () => {
    const submit = vi.fn<StageAdvancePorts["submit"]>(() => Promise.reject(new TypeError("connection lost")));
    const { controller } = fixture({ submit });
    await controller.start(true);
    expect(controller.getSnapshot()).toMatchObject({ phase: "reached", confirmed: false });
    await controller.continue(true);
    expect(submit).toHaveBeenCalledTimes(1);
  });

  it("断线后仍为 INSPIRATION 时，显式继续先读再按相同 key、决策和 trace 重放", async () => {
    const order: string[] = [];
    let reads = 0;
    let writes = 0;
    const read = vi.fn<StageAdvancePorts["read"]>(() => {
      order.push("GET");
      return Promise.resolve(++reads < 3 ? project : outline);
    });
    const submit = vi.fn<StageAdvancePorts["submit"]>(() => {
      order.push("POST");
      return ++writes === 1 ? Promise.reject(new TypeError("lost response")) : Promise.resolve();
    });
    const { controller } = fixture({ read, submit });
    await controller.start(true);
    expect(controller.getSnapshot().phase).toBe("unknown");
    await controller.continue(true);
    expect(order).toEqual(["POST", "GET", "GET", "POST", "GET"]);
    expect(submit.mock.calls[1]?.[0]).toBe(submit.mock.calls[0]?.[0]);
    expect(submit.mock.calls[1]?.[1]).toMatchObject({
      idempotencyKey: submit.mock.calls[0]?.[1].idempotencyKey,
      traceId: submit.mock.calls[0]?.[1].traceId
    });
    expect(controller.getSnapshot()).toMatchObject({ phase: "reached", confirmed: true });
  });

  it("同 key 的 CSRF 拒绝不能结算之前的未知请求", async () => {
    let writes = 0;
    const submit = vi.fn<StageAdvancePorts["submit"]>(() =>
      Promise.reject(++writes === 1 ? new TypeError("lost response") : error("auth.csrf_invalid"))
    );
    const { controller } = fixture({ submit, read: () => Promise.resolve(project) });
    await controller.start(true);
    const original = controller.getSnapshot().operation;
    await controller.continue(true);
    expect(controller.getSnapshot()).toMatchObject({ phase: "unknown", operation: original });
    await controller.start(true);
    expect(submit).toHaveBeenCalledTimes(2);
  });

  it("未知结果经过可重试响应后，前置拒绝仍不能释放原决策身份", async () => {
    const responses = [
      new TypeError("lost response"),
      error("director.turn_in_progress"),
      error("auth.csrf_invalid")
    ];
    const submit = vi.fn<StageAdvancePorts["submit"]>(() =>
      Promise.reject(responses.shift() ?? new Error("意外重放"))
    );
    const { controller } = fixture({ submit, read: () => Promise.resolve(project) });
    await controller.start(true);
    const original = controller.getSnapshot().operation;
    await controller.continue(true);
    expect(controller.getSnapshot()).toMatchObject({ phase: "retryable", operation: original });
    await controller.continue(true);
    expect(controller.getSnapshot()).toMatchObject({ phase: "unknown", operation: original });
    await controller.start(true);
    expect(submit).toHaveBeenCalledTimes(3);
    expect(submit.mock.calls.map(([operation]) => operation)).toEqual([original, original, original]);
  });

  it("没有未知结果时，可重试响应之后的前置拒绝仍可结束决策", async () => {
    const responses = [error("director.turn_in_progress"), error("auth.csrf_invalid")];
    const submit = vi.fn<StageAdvancePorts["submit"]>(() =>
      Promise.reject(responses.shift() ?? new Error("意外重放"))
    );
    const { controller } = fixture({ submit, read: () => Promise.resolve(project) });
    await controller.start(true);
    const original = controller.getSnapshot().operation;
    expect(controller.getSnapshot().phase).toBe("retryable");
    await controller.continue(true);
    expect(controller.getSnapshot()).toMatchObject({ phase: "rejected", operation: original });
    await controller.start(true);
    expect(controller.getSnapshot().operation?.key).not.toBe(original?.key);
  });

  it("导入前状态不能证明已进入大纲，也不能触发重放", async () => {
    const submit = vi.fn<StageAdvancePorts["submit"]>(() => Promise.reject(new TypeError("lost response")));
    const { controller } = fixture({
      submit,
      read: () => Promise.resolve({ ...project, status: "ONBOARDING" })
    });
    await controller.start(true);
    expect(controller.getSnapshot()).toMatchObject({ phase: "unknown", confirmed: false });
    expect(controller.getSnapshot().readError).toBeInstanceOf(Error);
    await controller.continue(true);
    expect(controller.getSnapshot().phase).toBe("unknown");
    expect(submit).toHaveBeenCalledTimes(1);
  });

  it("共享 lease 冲突可见，用户继续时仍复用原身份；本地 pending 时只读不重放", async () => {
    const submit = vi.fn<StageAdvancePorts["submit"]>(() =>
      Promise.reject(error("director.turn_in_progress"))
    );
    const { controller } = fixture({ submit, read: () => Promise.resolve(project) });
    await controller.start(true);
    const operation = controller.getSnapshot().operation;
    expect(controller.getSnapshot().phase).toBe("retryable");
    await controller.continue(false);
    expect(submit).toHaveBeenCalledTimes(1);
    expect(controller.getSnapshot()).toMatchObject({ phase: "unknown", operation });
    await controller.continue(true);
    expect(submit).toHaveBeenCalledTimes(2);
    expect(submit.mock.calls[1]?.[0]).toBe(operation);
  });

  it("已知成功后的项目读取失败只允许重新读取，不重复 POST", async () => {
    let reads = 0;
    const { controller, submit } = fixture({
      read: () => {
        return ++reads === 1 ? Promise.reject(new Error("GET failed")) : Promise.resolve(outline);
      }
    });
    await controller.start(true);
    expect(controller.getSnapshot()).toMatchObject({ phase: "refresh_failed", confirmed: true });
    await controller.continue(false);
    expect(controller.getSnapshot()).toMatchObject({ phase: "reached", confirmed: true });
    expect(submit).toHaveBeenCalledTimes(1);
  });

  it("发布已确认写入时同步交接，不得启动已停止所有者的读取", async () => {
    let stop = (): void => undefined;
    const { controller, read } = fixture({
      confirmed: () => {
        stop();
      }
    });
    stop = () => {
      controller.suspend();
    };
    await controller.start(true);
    expect(controller.getSnapshot()).toMatchObject({ phase: "refresh_failed", confirmed: true });
    expect(read).not.toHaveBeenCalled();
  });

  it("项目读取挂起时有界结束，保留已确认写结果并释放计时器", async () => {
    vi.useFakeTimers();
    const held = deferred<typeof project>();
    const { controller, submit } = fixture({ read: () => held.promise });
    const pending = controller.start(true);
    await vi.advanceTimersByTimeAsync(STAGE_PROJECT_READ_TIMEOUT_MS);
    await pending;
    expect(controller.getSnapshot()).toMatchObject({ phase: "refresh_failed", confirmed: true });
    expect(controller.getSnapshot().readError).toBeInstanceOf(Error);
    expect(submit).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(["project.minimum_structure_missing", "auth.csrf_invalid"] as const)(
    "首次明确拒绝 %s 不伪造成功，下一次点击是新决策",
    async (code) => {
      const submit = vi.fn<StageAdvancePorts["submit"]>(() => Promise.reject(error(code)));
      const { controller } = fixture({ submit });
      await controller.start(true);
      const first = controller.getSnapshot().operation;
      expect(controller.getSnapshot().phase).toBe("rejected");
      const failure = controller.getSnapshot().error;
      expect(failure).toBeInstanceOf(ApiError);
      if (failure instanceof ApiError) expect(failure.errorCode).toBe(code);
      await controller.start(true);
      expect(controller.getSnapshot().operation?.key).not.toBe(first?.key);
    }
  );

  it("卸载先保存身份并交接项目，忽略迟到成功；重入只按原身份恢复", async () => {
    const post = deferred<undefined>();
    const submit = vi.fn<StageAdvancePorts["submit"]>(() => post.promise);
    const { controller, handoff } = fixture({ submit, read: () => Promise.resolve(project) });
    const pending = controller.start(true);
    const operation = controller.getSnapshot().operation;
    controller.suspend();
    await pending;
    expect(handoff).toHaveBeenCalledTimes(1);
    expect(controller.getSnapshot()).toMatchObject({ phase: "unknown", operation });
    post.resolve(undefined);
    await Promise.resolve();
    expect(controller.getSnapshot()).toMatchObject({ phase: "unknown", operation });
  });

  it("session 退休会终止请求并清除身份，迟到结果不能重建", async () => {
    const post = deferred<undefined>();
    const { controller } = fixture({ submit: () => post.promise });
    const pending = controller.start(true);
    controller.retire();
    await pending;
    post.resolve(undefined);
    await Promise.resolve();
    expect(controller.getSnapshot()).toMatchObject({ phase: "idle", operation: null });
    await controller.start(true);
    expect(controller.getSnapshot().phase).toBe("idle");
  });
});
