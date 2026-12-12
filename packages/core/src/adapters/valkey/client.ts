/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：封装共享 Valkey 连接、最小命令端口、故障广播与有界关闭。
 */

import { createClient } from "@redis/client";

export interface ValkeyConfig {
  readonly url: string;
}

export interface ValkeyClientLogger {
  readonly info: (obj: Readonly<Record<string, unknown>>, msg: string) => void;
  readonly warn: (obj: Readonly<Record<string, unknown>>, msg: string) => void;
  readonly error: (obj: Readonly<Record<string, unknown>>, msg: string) => void;
}

export type ValkeyUnavailableListener = (error: Error) => void;

/**
 * #32 / #38 / #101 共用的唯一 Valkey 端口。这里只暴露 PING、受限 SET 与 Lua EVAL；
 * 业务层不能取得底层 driver，也不能另建连接绕过故障广播和生命周期管理。
 */
export interface ValkeyClient {
  readonly isReady: boolean;
  /** 每次连接不可用时递增；旧租约据此识别“断线后虽重连，但本任务已不再可信”。 */
  readonly connectionEpoch: number;
  ping(): Promise<string>;
  setNxPx(key: string, value: string, ttlMs: number): Promise<boolean>;
  eval(script: string, keys: readonly string[], args: readonly string[]): Promise<unknown>;
  subscribeUnavailable(listener: ValkeyUnavailableListener): () => void;
  close(): Promise<void>;
}

/** 仅作为 adapter 测试 seam；生产由 createNodeRedisDriver 创建，组合根不会注入替身。 */
export interface ValkeyDriver {
  readonly isOpen: boolean;
  readonly isReady: boolean;
  connect(): Promise<void>;
  ping(signal: AbortSignal): Promise<string>;
  setNxPx(key: string, value: string, ttlMs: number, signal: AbortSignal): Promise<string | null>;
  eval(
    script: string,
    keys: readonly string[],
    args: readonly string[],
    signal: AbortSignal
  ): Promise<unknown>;
  close(): Promise<void>;
  destroy(): void;
  onError(listener: (error: Error) => void): void;
  onReconnecting(listener: () => void): void;
  onReady(listener: () => void): void;
}

export interface CreateValkeyClientDeps {
  readonly logger: ValkeyClientLogger;
  /** 单测注入点；生产不得覆盖。 */
  readonly driverFactory?: (config: Readonly<ValkeyConfig>) => ValkeyDriver;
  /** 单测可缩短；生产固定使用下方有界值，不进入 env。 */
  readonly commandTimeoutMs?: number;
  readonly closeTimeoutMs?: number;
}

const VALKEY_CONNECT_TIMEOUT_MS = 5_000;
const VALKEY_COMMAND_TIMEOUT_MS = 5_000;
const VALKEY_CLOSE_TIMEOUT_MS = 5_000;
const INITIAL_CONNECT_MAX_RETRIES = 3;

export class ValkeyConnectionUnavailableError extends Error {
  constructor(message: string, cause?: unknown) {
    super(message, cause === undefined ? undefined : { cause });
    this.name = "ValkeyConnectionUnavailableError";
  }
}

export class ValkeyCommandError extends Error {
  constructor(
    readonly command: "PING" | "SET" | "EVAL",
    cause: unknown
  ) {
    super(`Valkey ${command} 执行失败`, { cause });
    this.name = "ValkeyCommandError";
  }
}

export class ValkeyCloseTimeoutError extends Error {
  constructor(timeoutMs: number) {
    super(`Valkey client 在 ${String(timeoutMs)}ms 内未完成关闭`);
    this.name = "ValkeyCloseTimeoutError";
  }
}

function errorFields(error: Error): Readonly<Record<string, unknown>> {
  return {
    err_name: error.name,
    err_message: error.message,
    stack: error.stack
  };
}

function toError(value: unknown): Error {
  return value instanceof Error ? value : new Error(String(value));
}

function positiveTimeout(value: number | undefined, fallback: number): number {
  if (value === undefined) return fallback;
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new RangeError("Valkey timeout 必须是正安全整数");
  }
  return value;
}

/** 测试可读取该 driver 自己的 client ID，以免根据连接列表差集误断其他客户端。 */
export function createNodeRedisDriver(
  config: Readonly<ValkeyConfig>,
  captureClientId?: (readId: () => Promise<number>, killId: (id: number) => Promise<unknown>) => void
): ValkeyDriver {
  let hasReachedReady = false;
  const raw = createClient({
    url: config.url,
    // 正确性命令不得在断线期间排队、重连后补发；调用方必须立即看到失败并停止旧任务。
    disableOfflineQueue: true,
    socket: {
      connectTimeout: VALKEY_CONNECT_TIMEOUT_MS,
      reconnectStrategy: (retries, cause) => {
        // 启动期有界失败，避免 container 永久卡在 connect；首次 ready 后允许后台重连，
        // 但 error/reconnecting 会先广播并让全部旧租约任务失效。
        if (!hasReachedReady && retries >= INITIAL_CONNECT_MAX_RETRIES) {
          return new ValkeyConnectionUnavailableError("Valkey 启动连接重试耗尽", cause);
        }
        return Math.min(100 * 2 ** retries, 2_000);
      }
    }
  });
  raw.on("ready", () => {
    hasReachedReady = true;
  });
  captureClientId?.(
    () => raw.withAbortSignal(AbortSignal.timeout(VALKEY_COMMAND_TIMEOUT_MS)).clientId(),
    (id) =>
      raw
        .withAbortSignal(AbortSignal.timeout(VALKEY_COMMAND_TIMEOUT_MS))
        .sendCommand(["CLIENT", "KILL", "ID", String(id)])
  );

  return {
    get isOpen() {
      return raw.isOpen;
    },
    get isReady() {
      return raw.isReady;
    },
    connect: async () => {
      await raw.connect();
    },
    ping: async (signal) => raw.withAbortSignal(signal).ping(),
    setNxPx: async (key, value, ttlMs, signal) =>
      raw.withAbortSignal(signal).set(key, value, {
        condition: "NX",
        expiration: { type: "PX", value: ttlMs }
      }),
    eval: async (script, keys, args, signal) =>
      raw.withAbortSignal(signal).eval(script, { keys: [...keys], arguments: [...args] }),
    close: async () => {
      await raw.close();
    },
    destroy: () => {
      raw.destroy();
    },
    onError: (listener) => {
      raw.on("error", listener);
    },
    onReconnecting: (listener) => {
      raw.on("reconnecting", listener);
    },
    onReady: (listener) => {
      raw.on("ready", listener);
    }
  };
}

/**
 * 创建并连接共享 client。连接事件先注册、后 connect，保证启动期与运行期错误都可观测；
 * 命令以 AbortSignal 做有界等待，close 超时会 destroy socket 并显式 reject。
 */
export async function createValkeyClient(
  config: Readonly<ValkeyConfig>,
  deps: Readonly<CreateValkeyClientDeps>
): Promise<ValkeyClient> {
  const driver = (deps.driverFactory ?? createNodeRedisDriver)(config);
  const commandTimeoutMs = positiveTimeout(deps.commandTimeoutMs, VALKEY_COMMAND_TIMEOUT_MS);
  const closeTimeoutMs = positiveTimeout(deps.closeTimeoutMs, VALKEY_CLOSE_TIMEOUT_MS);
  const listeners = new Set<ValkeyUnavailableListener>();
  let connectionEpoch = 0;
  let outageActive = false;
  let lastUnavailableError: Error | undefined;
  let closing = false;
  let closePromise: Promise<void> | undefined;

  const notifyUnavailable = (error: Error): void => {
    if (closing) return;
    if (!outageActive) {
      outageActive = true;
      connectionEpoch += 1;
      lastUnavailableError = error;
      for (const listener of listeners) {
        try {
          listener(error);
        } catch (listenerError) {
          const normalized = toError(listenerError);
          deps.logger.error(
            { event: "valkey.client.unavailable_listener_failed", ...errorFields(normalized) },
            "Valkey 不可用监听器抛错"
          );
        }
      }
    }
  };

  driver.onError((error) => {
    deps.logger.error({ event: "valkey.client.error", ...errorFields(error) }, "Valkey 连接错误");
    notifyUnavailable(error);
  });
  driver.onReconnecting(() => {
    const error = new ValkeyConnectionUnavailableError("Valkey 连接中断，正在重连");
    deps.logger.warn(
      { event: "valkey.client.reconnecting", connection_epoch: connectionEpoch },
      "Valkey 正在重连；旧租约任务保持失效"
    );
    notifyUnavailable(error);
  });
  driver.onReady(() => {
    const recovered = outageActive;
    outageActive = false;
    lastUnavailableError = undefined;
    deps.logger.info(
      {
        event: recovered ? "valkey.client.recovered" : "valkey.client.ready",
        connection_epoch: connectionEpoch
      },
      recovered ? "Valkey 已恢复；仅允许新任务使用连接" : "Valkey 连接就绪"
    );
  });

  try {
    await driver.connect();
  } catch (cause) {
    const error = toError(cause);
    deps.logger.error(
      { event: "valkey.client.connect_failed", ...errorFields(error) },
      "Valkey 启动连接失败"
    );
    driver.destroy();
    throw new ValkeyConnectionUnavailableError("Valkey 启动连接失败", error);
  }

  const runCommand = async <T>(
    command: "PING" | "SET" | "EVAL",
    operation: (signal: AbortSignal) => Promise<T>
  ): Promise<T> => {
    if (!driver.isReady || outageActive || closing) {
      throw new ValkeyCommandError(command, new ValkeyConnectionUnavailableError("Valkey 当前不可用"));
    }
    const controller = new AbortController();
    const timeout = setTimeout(() => {
      controller.abort(new ValkeyConnectionUnavailableError(`Valkey ${command} 命令超时`));
    }, commandTimeoutMs);
    timeout.unref();
    try {
      return await operation(controller.signal);
    } catch (cause) {
      const error = toError(cause);
      deps.logger.error(
        { event: "valkey.command.failed", command, ...errorFields(error) },
        "Valkey 命令执行失败"
      );
      throw new ValkeyCommandError(command, error);
    } finally {
      clearTimeout(timeout);
    }
  };

  const client: ValkeyClient = {
    get isReady() {
      return driver.isReady && !outageActive && !closing;
    },
    get connectionEpoch() {
      return connectionEpoch;
    },
    ping: async () => runCommand("PING", async (signal) => driver.ping(signal)),
    setNxPx: async (key, value, ttlMs) => {
      if (!Number.isSafeInteger(ttlMs) || ttlMs < 1) {
        throw new RangeError("Valkey SET PX ttlMs 必须是正安全整数");
      }
      const reply = await runCommand("SET", async (signal) => driver.setNxPx(key, value, ttlMs, signal));
      if (reply === null) return false;
      if (reply === "OK") return true;
      throw new ValkeyCommandError("SET", new Error(`Valkey SET 返回未识别响应：${reply}`));
    },
    eval: async (script, keys, args) =>
      runCommand("EVAL", async (signal) => driver.eval(script, keys, args, signal)),
    subscribeUnavailable: (listener) => {
      if (outageActive && lastUnavailableError !== undefined) {
        listener(lastUnavailableError);
        return () => {
          /* 已同步通知，无需登记。 */
        };
      }
      listeners.add(listener);
      let subscribed = true;
      return () => {
        if (!subscribed) return;
        subscribed = false;
        listeners.delete(listener);
      };
    },
    close: () => {
      closePromise ??= (async () => {
        closing = true;
        listeners.clear();
        if (!driver.isOpen) return;
        const closeOperation = driver.close();
        let timeout: NodeJS.Timeout | undefined;
        const timeoutOperation = new Promise<never>((_resolve, reject) => {
          timeout = setTimeout(() => {
            reject(new ValkeyCloseTimeoutError(closeTimeoutMs));
          }, closeTimeoutMs);
          timeout.unref();
        });
        try {
          await Promise.race([closeOperation, timeoutOperation]);
          deps.logger.info({ event: "valkey.client.closed" }, "Valkey 连接已关闭");
        } catch (cause) {
          const error = toError(cause);
          driver.destroy();
          deps.logger.error(
            { event: "valkey.client.close_failed", ...errorFields(error) },
            "Valkey 有界关闭失败，已强制销毁 socket"
          );
          throw error;
        } finally {
          if (timeout !== undefined) clearTimeout(timeout);
        }
      })();
      return closePromise;
    }
  };

  return client;
}
