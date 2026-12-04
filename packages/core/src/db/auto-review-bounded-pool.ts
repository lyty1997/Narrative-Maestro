/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：管理自动审核专用连接池的事务截止、角色校验与有界回收。
 */

import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import type { Sql } from "postgres";

import { AutoReviewScanFailure } from "../repositories/auto-review-scan-repository.ts";
import { assertRoleAttributes, RoleAssertionError } from "./client.ts";
import type { DbClientLogger, DbPoolConfig } from "./client.ts";
import * as schema from "./schema.ts";
import type { DbTransaction } from "./transaction.ts";

const OPERATION_TIMEOUT_MS = 12_000;
const SHUTDOWN_TIMEOUT_SEC = 5;
const CONNECT_TIMEOUT_SEC = 3;
const STATEMENT_TIMEOUT_MS = 2_000;

interface PoolEntry {
  readonly sql: Sql;
  ending: Promise<void> | undefined;
}

export interface AutoReviewPoolOptions {
  readonly logger?: DbClientLogger;
  /** 仅用于加速故障路径测试。 */
  readonly operationTimeoutMs?: number;
  readonly shutdownTimeoutSec?: number;
}

interface BoundedPoolSettings {
  readonly databaseUrl: string;
  readonly applicationName: string;
  readonly label: string;
  readonly bypassRls: boolean;
  readonly readOnly: boolean;
}

/** 单 owner、单活动事务；回收失败时禁止创建替代连接。 */
export function createAutoReviewBoundedPool(
  config: Readonly<DbPoolConfig>,
  settings: Readonly<BoundedPoolSettings>,
  options: Readonly<AutoReviewPoolOptions> = {}
): {
  run<T>(fn: (tx: DbTransaction, assertActive: () => void) => Promise<T>): Promise<T>;
  close(): Promise<void>;
} {
  const operationTimeoutMs = options.operationTimeoutMs ?? OPERATION_TIMEOUT_MS;
  const shutdownTimeoutSec = options.shutdownTimeoutSec ?? SHUTDOWN_TIMEOUT_SEC;
  if (
    !Number.isSafeInteger(operationTimeoutMs) ||
    operationTimeoutMs < 1 ||
    !Number.isFinite(shutdownTimeoutSec) ||
    shutdownTimeoutSec <= 0
  )
    throw new RangeError("自动审核连接池时限无效");
  let pool: PoolEntry | undefined;
  let active: Promise<void> | undefined;
  let retirementFailed = false;
  let closed = false;
  let closePromise: Promise<void> | undefined;

  function createPool(): PoolEntry {
    const sql = postgres(settings.databaseUrl, {
      max: 1,
      connect_timeout: Math.min(
        config.timeouts?.connectTimeoutSec ?? CONNECT_TIMEOUT_SEC,
        CONNECT_TIMEOUT_SEC
      ),
      idle_timeout: config.timeouts?.idleTimeoutSec ?? 30,
      max_lifetime: config.timeouts?.maxLifetimeSec ?? 1800,
      onnotice: (notice) => {
        const severity = notice["severity"] ?? notice["severity_local"] ?? "UNKNOWN";
        if (["WARNING", "ERROR", "FATAL", "PANIC"].includes(severity))
          options.logger?.warn(
            {
              event: "auto_review.pool_notice",
              pool: settings.applicationName,
              severity,
              code: notice["code"]
            },
            "自动审核连接池收到数据库警告"
          );
      },
      onclose: (connId) => {
        options.logger?.debug(
          { event: "auto_review.pool_connection_closed", pool: settings.applicationName, connId },
          "自动审核连接已关闭"
        );
      },
      connection: {
        application_name: settings.applicationName,
        statement_timeout: STATEMENT_TIMEOUT_MS,
        idle_in_transaction_session_timeout: config.timeouts?.idleInTransactionTimeoutMs ?? 60_000
      }
    });
    return { sql, ending: undefined };
  }
  function retire(entry: PoolEntry, timeout: number): Promise<void> {
    if (pool === entry) pool = undefined;
    if (entry.ending === undefined) {
      let ending: Promise<void>;
      try {
        ending = entry.sql.end({ timeout });
      } catch (error) {
        ending = Promise.reject(error instanceof Error ? error : new Error("自动审核连接池回收失败"));
      }
      entry.ending = ending.catch((error: unknown) => {
        retirementFailed = true;
        throw error instanceof Error ? error : new Error("自动审核连接池回收失败");
      });
    }
    void entry.ending.catch(() => undefined);
    return entry.ending;
  }
  return {
    run<T>(fn: (tx: DbTransaction, assertActive: () => void) => Promise<T>): Promise<T> {
      if (closed) return Promise.reject(new AutoReviewScanFailure("closed"));
      if (retirementFailed || active !== undefined)
        return Promise.reject(new AutoReviewScanFailure("unavailable"));
      const entry = pool ?? createPool();
      pool = entry;
      let expired = false;
      const assertActive = (): void => {
        if (expired) throw new AutoReviewScanFailure("deadline");
        if (closed) throw new AutoReviewScanFailure("closed");
      };
      const timer = setTimeout(() => {
        expired = true;
        void retire(entry, 0);
      }, operationTimeoutMs);
      timer.unref();
      const work = Promise.resolve().then(async (): Promise<T> => {
        // postgres.js 在连接关闭时可能先让 begin() 返回，事务回调仍在收敛。
        // 单独追踪回调，避免新池与旧回调交叠；写入方还须在每个异步阶段后检查 assertActive。
        let callbackDone: Promise<void> | undefined;
        try {
          const db = drizzle(entry.sql, { schema });
          const result = await db.transaction(
            (tx) => {
              const callback = (async () => {
                await assertRoleAttributes(
                  tx,
                  { rolsuper: false, rolbypassrls: settings.bypassRls },
                  settings.label
                );
                assertActive();
                const result = await fn(tx, assertActive);
                assertActive();
                return result;
              })();
              callbackDone = callback.then(
                () => undefined,
                () => undefined
              );
              return callback;
            },
            settings.readOnly ? { accessMode: "read only" } : undefined
          );
          assertActive();
          return result;
        } catch (error) {
          if (expired) throw new AutoReviewScanFailure("deadline", error);
          if (closed) throw new AutoReviewScanFailure("closed", error);
          if (error instanceof RoleAssertionError) {
            await retire(entry, 0);
            throw new AutoReviewScanFailure("role_invalid", error);
          }
          throw new AutoReviewScanFailure("unavailable", error);
        } finally {
          try {
            if (callbackDone !== undefined) await callbackDone;
            if (entry.ending !== undefined) await entry.ending;
          } finally {
            clearTimeout(timer);
            active = undefined;
          }
        }
      });
      active = work.then(
        () => undefined,
        () => undefined
      );
      return work;
    },
    close() {
      if (closePromise !== undefined) return closePromise;
      closed = true;
      const ending = pool === undefined ? Promise.resolve() : retire(pool, shutdownTimeoutSec);
      const draining = active ?? Promise.resolve();
      closePromise = Promise.allSettled([ending, draining]).then(([poolResult]) => {
        if (poolResult.status === "rejected" || retirementFailed)
          throw new AutoReviewScanFailure("unavailable");
      });
      return closePromise;
    }
  };
}
