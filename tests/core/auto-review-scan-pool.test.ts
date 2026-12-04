/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：验证截止后连接池回收失败不会被关闭流程吞掉。
 */

import { afterEach, describe, expect, it, vi } from "vitest";

const fake = vi.hoisted(() => ({ create: vi.fn() }));
vi.mock("postgres", () => ({ default: fake.create }));
import { createAutoReviewScanPool } from "../../packages/core/src/db/auto-review-scan-pool.ts";
import { createAutoReviewBoundedPool } from "../../packages/core/src/db/auto-review-bounded-pool.ts";

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: Error) => void;
  const promise = new Promise<T>((done, fail) => {
    resolve = done;
    reject = fail;
  });
  return { promise, resolve, reject };
}

/** 模拟 postgres.js 的池及每个 begin 实际取得的连接。 */
function testPool(role: () => Promise<unknown>, end: () => Promise<unknown>, poolRole = role) {
  return Object.assign(() => poolRole(), {
    unsafe: poolRole,
    options: { parsers: {}, serializers: {} },
    begin: (fn: (connection: { unsafe: (query: string) => Promise<unknown> }) => Promise<unknown>) =>
      fn({ unsafe: (query) => (query.startsWith("set transaction") ? Promise.resolve([]) : role()) }),
    end
  });
}

afterEach(() => {
  vi.useRealTimers();
});

describe("AutoReviewScanPool 关闭失败", () => {
  it("驱动先因断连返回时仍等待事务回调，并阻止回调迟到写入", async () => {
    const gate = deferred<undefined>();
    const entered = deferred<undefined>();
    const disconnected = deferred<never>();
    const role = () => Promise.resolve([{ rolsuper: false, rolbypassrls: false }]);
    const end = vi.fn(() => {
      disconnected.reject(new Error("connection closed"));
      return Promise.resolve();
    });
    const sql = Object.assign(testPool(role, end), {
      begin: (fn: (connection: { unsafe: () => Promise<unknown> }) => Promise<unknown>) =>
        Promise.race([fn({ unsafe: role }), disconnected.promise])
    });
    fake.create.mockReset().mockReturnValue(sql);
    const pool = createAutoReviewBoundedPool(
      { appDatabaseUrl: "postgresql://unused/app", systemDatabaseUrl: "postgresql://unused/system" },
      {
        databaseUrl: "postgresql://unused/app",
        applicationName: "nm-test",
        label: "测试池",
        bypassRls: false,
        readOnly: false
      }
    );
    const write = vi.fn();
    const running = pool
      .run(async (_tx, assertActive) => {
        entered.resolve(undefined);
        await gate.promise;
        assertActive();
        write();
      })
      .then(
        () => null,
        (error: unknown) => error
      );
    await entered.promise;
    let closed = false;
    const closing = pool.close().then(() => {
      closed = true;
    });
    await Promise.resolve();
    expect(closed).toBe(false);
    gate.resolve(undefined);
    await closing;
    expect(await running).toMatchObject({ reason: "closed" });
    expect(write).not.toHaveBeenCalled();
  });

  it.each([
    { rolsuper: false, rolbypassrls: false },
    { rolsuper: true, rolbypassrls: true }
  ])("池重连后按扫描事务的新角色拒绝派发 %o", async (replacement) => {
    const role = vi
      .fn()
      .mockResolvedValueOnce([{ rolsuper: false, rolbypassrls: true }])
      .mockResolvedValue([replacement]);
    const end = vi.fn(() => Promise.resolve());
    const poolRole = () => Promise.resolve([{ rolsuper: false, rolbypassrls: true }]);
    fake.create.mockReset().mockReturnValue(testPool(role, end, poolRole));
    const source = createAutoReviewScanPool({
      appDatabaseUrl: "postgresql://unused/app",
      systemDatabaseUrl: "postgresql://unused/system"
    });
    const scan = vi.fn(() => Promise.resolve());
    try {
      await source.withScan(scan);
      await expect(source.withScan(scan)).rejects.toMatchObject({ reason: "role_invalid" });
      expect(scan).toHaveBeenCalledTimes(1);
      expect(end).toHaveBeenCalledTimes(1);
    } finally {
      await source.close();
    }
  });
  it("生产默认扫描截止恰为 12 秒，超时后立即回收专用池", async () => {
    vi.useFakeTimers();
    fake.create.mockReset();
    const roleQuery = deferred<unknown>();
    const end = vi.fn(() => {
      roleQuery.reject(new Error("interrupted"));
      return Promise.resolve();
    });
    fake.create.mockReturnValue(testPool(() => roleQuery.promise, end));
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
    fake.create.mockReturnValue(testPool(() => roleQuery.promise, end));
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
    const sql = testPool(() => roleQuery.promise, end);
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
    const sql = testPool(() => roleQuery.promise, end);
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
