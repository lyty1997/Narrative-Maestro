/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：管理自动审核专用只读扫描池与客户端截止回收。
 */

import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import type { Sql } from "postgres";

import { PgAutoReviewScanRepository } from "../repositories/pg/auto-review-scan-repository.ts";
import { AutoReviewScanFailure } from "../repositories/auto-review-scan-repository.ts";
import type {
  AutoReviewScanRepository,
  AutoReviewScanSource
} from "../repositories/auto-review-scan-repository.ts";
import { assertRoleAttributes, RoleAssertionError } from "./client.ts";
import type { DbClientLogger, DbPoolConfig } from "./client.ts";
import * as schema from "./schema.ts";

const OPERATION_TIMEOUT_MS = 12_000;
const SHUTDOWN_TIMEOUT_SEC = 5;
const CONNECT_TIMEOUT_SEC = 3;
const STATEMENT_TIMEOUT_MS = 2_000;

interface PoolEntry {
  readonly sql: Sql;
  verified: boolean;
  ending: Promise<void> | undefined;
}

export interface AutoReviewScanPoolOptions {
  readonly logger?: DbClientLogger;
  /** 仅用于加速故障路径测试。 */
  readonly operationTimeoutMs?: number;
  readonly shutdownTimeoutSec?: number;
}

/** 每个协调器独占最多一条 system 连接，仓储只暴露最小只读工作集。 */
export function createAutoReviewScanPool(
  config: Readonly<DbPoolConfig>,
  options: Readonly<AutoReviewScanPoolOptions> = {}
): AutoReviewScanSource {
  const operationTimeoutMs = options.operationTimeoutMs ?? OPERATION_TIMEOUT_MS;
  const shutdownTimeoutSec = options.shutdownTimeoutSec ?? SHUTDOWN_TIMEOUT_SEC;
  if (
    !Number.isSafeInteger(operationTimeoutMs) ||
    operationTimeoutMs < 1 ||
    !Number.isFinite(shutdownTimeoutSec) ||
    shutdownTimeoutSec <= 0
  )
    throw new RangeError("自动审核扫描池时限无效");
  let pool: PoolEntry | undefined;
  let active: Promise<void> | undefined;
  let retirementFailed = false;
  let closed = false;
  let closePromise: Promise<void> | undefined;

  function createPool(): PoolEntry {
    const sql = postgres(config.systemDatabaseUrl, {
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
            { event: "auto_review.pool_notice", severity, code: notice["code"] },
            "自动审核扫描池收到数据库警告"
          );
      },
      onclose: (connId) => {
        options.logger?.debug(
          { event: "auto_review.pool_connection_closed", connId },
          "自动审核扫描连接已关闭"
        );
      },
      connection: {
        application_name: "nm-auto-review",
        statement_timeout: STATEMENT_TIMEOUT_MS,
        idle_in_transaction_session_timeout: config.timeouts?.idleInTransactionTimeoutMs ?? 60_000
      }
    });
    return { sql, verified: false, ending: undefined };
  }
  function retire(entry: PoolEntry, timeout: number): Promise<void> {
    if (pool === entry) pool = undefined;
    entry.verified = false;
    if (entry.ending === undefined) {
      let ending: Promise<void>;
      try {
        ending = entry.sql.end({ timeout });
      } catch (error) {
        ending = Promise.reject(error instanceof Error ? error : new Error("扫描池回收失败"));
      }
      entry.ending = ending.catch((error: unknown) => {
        retirementFailed = true;
        throw error instanceof Error ? error : new Error("扫描池回收失败");
      });
    }
    // 截止 timer 可能先触发；调用方仍会在 finally 或 close 中等待并汇总该 promise。
    void entry.ending.catch(() => undefined);
    return entry.ending;
  }
  return {
    withScan<T>(fn: (repository: AutoReviewScanRepository) => Promise<T>): Promise<T> {
      if (closed) return Promise.reject(new AutoReviewScanFailure("closed"));
      if (retirementFailed) return Promise.reject(new AutoReviewScanFailure("unavailable"));
      if (active !== undefined) return Promise.reject(new AutoReviewScanFailure("unavailable"));
      const entry = pool ?? createPool();
      pool = entry;
      let expired = false;
      const timer = setTimeout(() => {
        expired = true;
        void retire(entry, 0);
      }, operationTimeoutMs);
      timer.unref();
      const work = Promise.resolve().then(async (): Promise<T> => {
        try {
          if (!entry.verified) {
            await assertRoleAttributes(entry.sql, { rolsuper: false, rolbypassrls: true }, "自动审核扫描池");
            entry.verified = true;
          }
          if (expired) throw new AutoReviewScanFailure("deadline");
          if (closed) throw new AutoReviewScanFailure("closed");
          const db = drizzle(entry.sql, { schema });
          return await db.transaction((transaction) => fn(new PgAutoReviewScanRepository(transaction)));
        } catch (error) {
          if (expired) throw new AutoReviewScanFailure("deadline", error);
          if (closed) throw new AutoReviewScanFailure("closed", error);
          if (error instanceof RoleAssertionError) {
            await retire(entry, 0);
            throw new AutoReviewScanFailure("role_invalid", error);
          }
          throw new AutoReviewScanFailure("unavailable", error);
        } finally {
          clearTimeout(timer);
          try {
            if (entry.ending !== undefined) await entry.ending;
          } finally {
            active = undefined;
          }
        }
      });
      const tracked = work.then(
        () => undefined,
        () => undefined
      );
      active = tracked;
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
