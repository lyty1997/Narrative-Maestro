/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：验证截止后连接池回收失败不会被关闭流程吞掉。
 */

import { afterEach, describe, expect, it, vi } from "vitest";

const fake = vi.hoisted(() => ({ create: vi.fn() }));
vi.mock("postgres", () => ({ default: fake.create }));
import { createAutoReviewScanPool } from "../../packages/core/src/db/auto-review-scan-pool.ts";

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: Error) => void;
  const promise = new Promise<T>((done, fail) => {
    resolve = done;
    reject = fail;
  });
  return { promise, resolve, reject };
}

afterEach(() => {
  vi.useRealTimers();
});

describe("AutoReviewScanPool 关闭失败", () => {
  it("生产默认扫描截止恰为 12 秒，超时后立即回收专用池", async () => {
    vi.useFakeTimers();
    fake.create.mockReset();
    const roleQuery = deferred<unknown>();
    const end = vi.fn(() => {
      roleQuery.reject(new Error("interrupted"));
      return Promise.resolve();
    });
    fake.create.mockReturnValue(Object.assign(() => roleQuery.promise, { end }));
    const source = createAutoReviewScanPool({
      appDatabaseUrl: "postgresql://unused/app",
      systemDatabaseUrl: "postgresql://unused/system"
    });
    const running = source
      .withScan(() => Promise.resolve())
      .then(
        () => null,
        (error: unknown) => error
      );
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(11_999);
    expect(end).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(end).toHaveBeenCalledWith({ timeout: 0 });
    expect(await running).toMatchObject({ reason: "deadline" });
    await source.close();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("关闭专用池采用生产默认 5 秒回收上限", async () => {
    fake.create.mockReset();
    const roleQuery = deferred<unknown>();
    const end = vi.fn(() => {
      roleQuery.reject(new Error("interrupted"));
      return Promise.resolve();
    });
    fake.create.mockReturnValue(Object.assign(() => roleQuery.promise, { end }));
    const source = createAutoReviewScanPool({
      appDatabaseUrl: "postgresql://unused/app",
      systemDatabaseUrl: "postgresql://unused/system"
    });
    const running = source
      .withScan(() => Promise.resolve())
      .then(
        () => null,
        (error: unknown) => error
      );
    await Promise.resolve();
    const closing = source.close();
    expect(end).toHaveBeenCalledWith({ timeout: 5 });
    await closing;
    expect(await running).toMatchObject({ reason: "closed" });
  });
  it("deadline 已摘除池但销毁仍在途时，close 等待并报告销毁失败", async () => {
    fake.create.mockReset();
    const roleQuery = deferred<unknown>();
    const ending = deferred<undefined>();
    const end = vi.fn(() => ending.promise);
    const sql = Object.assign(() => roleQuery.promise, { end });
    fake.create.mockReturnValue(sql);
    const source = createAutoReviewScanPool(
      { appDatabaseUrl: "postgresql://unused/app", systemDatabaseUrl: "postgresql://unused/system" },
      { operationTimeoutMs: 10 }
    );
    const running = source
      .withScan(() => Promise.resolve())
      .then(
        () => null,
        (error: unknown) => error
      );
    await vi.waitFor(() => {
      expect(end).toHaveBeenCalledTimes(1);
    });
    let finished = false;
    const closing = source.close().then(
      () => {
        finished = true;
        return null;
      },
      (error: unknown) => {
        finished = true;
        return error;
      }
    );
    await Promise.resolve();
    expect(finished).toBe(false);
    roleQuery.reject(new Error("query interrupted"));
    ending.reject(new Error("secret pool close error"));
    await running;
    expect(await closing).toMatchObject({ reason: "unavailable" });
  });

  it("销毁失败后拒绝新建连接，后续关闭仍报告失败", async () => {
    fake.create.mockReset();
    const roleQuery = deferred<unknown>();
    const ending = deferred<undefined>();
    const end = vi.fn(() => ending.promise);
    const sql = Object.assign(() => roleQuery.promise, { end });
    fake.create.mockReturnValue(sql);
    const source = createAutoReviewScanPool(
      { appDatabaseUrl: "postgresql://unused/app", systemDatabaseUrl: "postgresql://unused/system" },
      { operationTimeoutMs: 10 }
    );
    const running = source
      .withScan(() => Promise.resolve())
      .then(
        () => null,
        (error: unknown) => error
      );
    await vi.waitFor(() => {
      expect(end).toHaveBeenCalledTimes(1);
    });
    roleQuery.reject(new Error("query interrupted"));
    ending.reject(new Error("secret pool close error"));
    await running;
    await expect(source.withScan(() => Promise.resolve())).rejects.toMatchObject({ reason: "unavailable" });
    expect(fake.create).toHaveBeenCalledTimes(1);
    await expect(source.close()).rejects.toMatchObject({ reason: "unavailable" });
  });
});
