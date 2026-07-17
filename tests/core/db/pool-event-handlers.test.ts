/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：验证数据库连接池事件处理的核心数据库行为与失败边界。
 */

/**
 * #31 连接池加固单测（快线，不连 PG）：createPoolEventHandlers 的 onnotice 严重度过滤 + onclose 生命周期日志。
 * 验证「PG 警告及以上才 warn、常规通知抑制」「连接关闭记 debug 不谎报 error」——连接事件可见、不埋雷。
 */
import { describe, expect, it, vi } from "vitest";

import { closeDbPools, createPoolEventHandlers } from "@narrative-maestro/core";

// spy logger：typed mock 本身即结构满足 DbClientLogger（debug/warn 可按端口签名调用），既能直接传给被测函数，
// 又能用 .mock.calls 强类型断言。显式给 vi.fn 函数签名，避免裸 Mock 类型过松导致 calls 退化为 any。
type LogFn = (obj: Readonly<Record<string, unknown>>, msg: string) => void;
interface SpyLogger {
  debug: ReturnType<typeof vi.fn<LogFn>>;
  warn: ReturnType<typeof vi.fn<LogFn>>;
}
function spyLogger(): SpyLogger {
  return { debug: vi.fn<LogFn>(), warn: vi.fn<LogFn>() };
}

describe("createPoolEventHandlers.onnotice（severity 过滤）", () => {
  it("WARNING → 转 logger.warn，携 pool/severity/code/message", () => {
    const logger = spyLogger();
    const { onnotice } = createPoolEventHandlers(logger, "nm-app");
    onnotice({ severity: "WARNING", code: "01000", message: "某处警告" });
    expect(logger.warn).toHaveBeenCalledTimes(1);
    const [obj] = logger.warn.mock.calls[0] ?? [];
    expect(obj).toMatchObject({
      event: "db.pool.notice",
      pool: "nm-app",
      severity: "WARNING",
      code: "01000",
      noticeMessage: "某处警告"
    });
  });

  it.each(["NOTICE", "LOG", "INFO", "DEBUG"])("常规通知 %s → 抑制，不落日志噪音", (severity) => {
    const logger = spyLogger();
    const { onnotice } = createPoolEventHandlers(logger, "nm-app");
    onnotice({ severity, message: "噪音" });
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it.each(["ERROR", "FATAL", "PANIC"])("严重通知 %s → 转 warn（不放过）", (severity) => {
    const logger = spyLogger();
    const { onnotice } = createPoolEventHandlers(logger, "nm-system");
    onnotice({ severity, message: "严重" });
    expect(logger.warn).toHaveBeenCalledTimes(1);
  });

  it("V(severity) 缺失时回退本地化 S(severity_local)", () => {
    const logger = spyLogger();
    const { onnotice } = createPoolEventHandlers(logger, "nm-app");
    onnotice({ severity_local: "WARNING", message: "回退" });
    expect(logger.warn).toHaveBeenCalledTimes(1);
  });

  it("完全无 severity 字段 → 当 UNKNOWN 抑制（不误报）", () => {
    const logger = spyLogger();
    const { onnotice } = createPoolEventHandlers(logger, "nm-app");
    onnotice({ message: "无 severity" });
    expect(logger.warn).not.toHaveBeenCalled();
  });
});

describe("createPoolEventHandlers.onclose（连接生命周期）", () => {
  it("连接关闭 → logger.debug 记 pool + connId（不谎报 error/warn）", () => {
    const logger = spyLogger();
    const { onclose } = createPoolEventHandlers(logger, "nm-system");
    onclose(7);
    expect(logger.warn).not.toHaveBeenCalled();
    expect(logger.debug).toHaveBeenCalledTimes(1);
    const [obj] = logger.debug.mock.calls[0] ?? [];
    expect(obj).toMatchObject({ event: "db.pool.connection_closed", pool: "nm-system", connId: 7 });
  });
});

describe("closeDbPools（双池关闭错误传播）", () => {
  it.each(["app", "system"] as const)("%s 单侧失败：两个池都尝试关闭，最终 reject 原错误", async (side) => {
    const failure = new Error(`${side} close failed`);
    const appEnd = vi.fn<() => Promise<unknown>>(() =>
      side === "app" ? Promise.reject(failure) : Promise.resolve()
    );
    const systemEnd = vi.fn<() => Promise<unknown>>(() =>
      side === "system" ? Promise.reject(failure) : Promise.resolve()
    );

    await expect(closeDbPools([{ end: appEnd }, { end: systemEnd }])).rejects.toBe(failure);
    expect(appEnd).toHaveBeenCalledOnce();
    expect(systemEnd).toHaveBeenCalledOnce();
  });

  it("双侧失败：两个根因都进入 AggregateError", async () => {
    const appFailure = new Error("app close failed");
    const systemFailure = new Error("system close failed");
    const appEnd = vi.fn<() => Promise<unknown>>(() => Promise.reject(appFailure));
    const systemEnd = vi.fn<() => Promise<unknown>>(() => Promise.reject(systemFailure));

    let caught: unknown;
    try {
      await closeDbPools([{ end: appEnd }, { end: systemEnd }]);
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(AggregateError);
    if (!(caught instanceof AggregateError)) throw new Error("期望 AggregateError");
    expect(caught.errors).toEqual([appFailure, systemFailure]);
    expect(appEnd).toHaveBeenCalledOnce();
    expect(systemEnd).toHaveBeenCalledOnce();
  });
});
