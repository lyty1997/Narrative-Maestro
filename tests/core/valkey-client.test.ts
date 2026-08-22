/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：验证共享 Valkey client 的配置、故障广播、命令与有界关闭契约。
 */

import { describe, expect, it, vi } from "vitest";

import {
  createValkeyClient,
  loadValkeyConfigFromEnv,
  ValkeyCloseTimeoutError
} from "@narrative-maestro/core";
import type { ValkeyClientLogger, ValkeyDriver } from "@narrative-maestro/core";

type LogFn = (obj: Readonly<Record<string, unknown>>, msg: string) => void;

function spyLogger(): {
  readonly logger: ValkeyClientLogger;
  readonly info: ReturnType<typeof vi.fn<LogFn>>;
  readonly warn: ReturnType<typeof vi.fn<LogFn>>;
  readonly error: ReturnType<typeof vi.fn<LogFn>>;
} {
  const info = vi.fn<LogFn>();
  const warn = vi.fn<LogFn>();
  const error = vi.fn<LogFn>();
  return { logger: { info, warn, error }, info, warn, error };
}

class FakeValkeyDriver implements ValkeyDriver {
  #open = false;
  #ready = false;
  readonly #errorListeners = new Set<(error: Error) => void>();
  readonly #reconnectingListeners = new Set<() => void>();
  readonly #readyListeners = new Set<() => void>();

  get isOpen(): boolean {
    return this.#open;
  }

  get isReady(): boolean {
    return this.#ready;
  }

  readonly connect = vi.fn<() => Promise<void>>(() => {
    this.#open = true;
    this.#ready = true;
    for (const listener of this.#readyListeners) listener();
    return Promise.resolve();
  });

  readonly ping = vi.fn<(signal: AbortSignal) => Promise<string>>(() => Promise.resolve("PONG"));

  readonly setNxPx = vi.fn<
    (key: string, value: string, ttlMs: number, signal: AbortSignal) => Promise<string | null>
  >(() => Promise.resolve("OK"));

  readonly eval = vi.fn<
    (
      script: string,
      keys: readonly string[],
      args: readonly string[],
      signal: AbortSignal
    ) => Promise<unknown>
  >(() => Promise.resolve(1));

  readonly close = vi.fn<() => Promise<void>>(() => {
    this.#ready = false;
    this.#open = false;
    return Promise.resolve();
  });

  readonly destroy = vi.fn<() => void>(() => {
    this.#ready = false;
    this.#open = false;
  });

  onError(listener: (error: Error) => void): void {
    this.#errorListeners.add(listener);
  }

  onReconnecting(listener: () => void): void {
    this.#reconnectingListeners.add(listener);
  }

  onReady(listener: () => void): void {
    this.#readyListeners.add(listener);
  }

  emitError(error: Error): void {
    this.#ready = false;
    for (const listener of this.#errorListeners) listener(error);
  }

  emitReconnecting(): void {
    for (const listener of this.#reconnectingListeners) listener();
  }

  emitReady(): void {
    this.#open = true;
    this.#ready = true;
    for (const listener of this.#readyListeners) listener();
  }
}

async function fixture(options: { readonly closeTimeoutMs?: number } = {}) {
  const driver = new FakeValkeyDriver();
  const logs = spyLogger();
  const client = await createValkeyClient(
    { url: "redis://127.0.0.1:6379" },
    {
      logger: logs.logger,
      driverFactory: () => driver,
      ...(options.closeTimeoutMs === undefined ? {} : { closeTimeoutMs: options.closeTimeoutMs })
    }
  );
  return { client, driver, logs };
}

describe("loadValkeyConfigFromEnv", () => {
  it.each(["redis://127.0.0.1:6379", "rediss://user:secret@valkey.internal:6380/1"])(
    "接受 Valkey URL：%s",
    (url) => {
      expect(loadValkeyConfigFromEnv({ VALKEY_URL: url })).toEqual({ url });
    }
  );

  it.each([undefined, "", "http://127.0.0.1:6379", "not-a-url"])(
    "缺失或非 redis(s) URL → fail-closed：%s",
    (url) => {
      expect(() => loadValkeyConfigFromEnv({ VALKEY_URL: url })).toThrow();
    }
  );
});

describe("共享 Valkey client", () => {
  it("只暴露 PING / SET NX PX / EVAL，并保持命令输入", async () => {
    const { client, driver } = await fixture();

    await expect(client.ping()).resolves.toBe("PONG");
    await expect(client.setNxPx("lease:key", "owner", 30_000)).resolves.toBe(true);
    await expect(client.eval("return 1", ["lease:key"], ["owner"])).resolves.toBe(1);
    expect(driver.setNxPx).toHaveBeenCalledWith("lease:key", "owner", 30_000, expect.any(AbortSignal));
    expect(driver.eval).toHaveBeenCalledWith("return 1", ["lease:key"], ["owner"], expect.any(AbortSignal));

    await client.close();
  });

  it("连接错误只递增一次 epoch、响亮记录并同步通知在途任务；恢复只放行新任务", async () => {
    const { client, driver, logs } = await fixture();
    const unavailable = vi.fn<(error: Error) => void>();
    const unsubscribe = client.subscribeUnavailable(unavailable);

    const failure = new Error("socket closed");
    driver.emitError(failure);
    driver.emitReconnecting();
    expect(client.isReady).toBe(false);
    expect(client.connectionEpoch).toBe(1);
    expect(unavailable).toHaveBeenCalledOnce();
    expect(unavailable).toHaveBeenCalledWith(failure);
    expect(logs.error).toHaveBeenCalledWith(
      expect.objectContaining({ event: "valkey.client.error", err_message: "socket closed" }),
      "Valkey 连接错误"
    );
    expect(logs.warn).toHaveBeenCalledWith(
      expect.objectContaining({ event: "valkey.client.reconnecting" }),
      expect.any(String)
    );

    driver.emitReady();
    expect(client.isReady).toBe(true);
    expect(client.connectionEpoch).toBe(1);
    expect(logs.info).toHaveBeenCalledWith(
      expect.objectContaining({ event: "valkey.client.recovered", connection_epoch: 1 }),
      expect.any(String)
    );

    unsubscribe();
    await client.close();
  });

  it("close 超时会 destroy socket、reject 根因，且不遗留 timeout", async () => {
    vi.useFakeTimers();
    try {
      const { client, driver, logs } = await fixture({ closeTimeoutMs: 25 });
      driver.close.mockImplementation(() => new Promise<void>(() => undefined));

      const closing = client.close();
      const rejected = expect(closing).rejects.toBeInstanceOf(ValkeyCloseTimeoutError);
      await vi.advanceTimersByTimeAsync(25);
      await rejected;
      expect(driver.destroy).toHaveBeenCalledOnce();
      expect(logs.error).toHaveBeenCalledWith(
        expect.objectContaining({ event: "valkey.client.close_failed" }),
        expect.any(String)
      );
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });
});
