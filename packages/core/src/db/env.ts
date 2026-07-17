/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：解析并校验 PostgreSQL 连接与池配置。
 */

/**
 * DB 连接环境变量的统一校验层（§5.3 + TS 规范「环境变量禁止直接 process.env，必须走统一校验层」）。
 * 用 zod 在系统边界把字符串校验/收窄成强类型 DbPoolConfig；调用方（apps/api）把 process.env 整包传进来，
 * 让 process.env 的读取只发生在边界、且必经校验，core 本身不直接碰 node 全局。
 */
import { z } from "zod";

import type { DbPoolConfig, DbPoolTimeouts } from "./client.ts";

// postgres 连接串校验：必须是可解析的 postgres:// 或 postgresql:// 串。
const PostgresUrlSchema = z
  .string()
  .min(1)
  .refine(
    (value) => {
      try {
        const protocol = new URL(value).protocol;
        return protocol === "postgres:" || protocol === "postgresql:";
      } catch {
        // 无法被 URL 解析 → 视为非法连接串（转成校验失败，不静默吞）。
        return false;
      }
    },
    { message: "必须是可解析的 postgres:// 或 postgresql:// 连接串" }
  );

export const DbEnvSchema = z.object({
  APP_DATABASE_URL: PostgresUrlSchema,
  SYSTEM_DATABASE_URL: PostgresUrlSchema,
  // 池大小可选；缺省由 client.ts 兜底为 10。coerce 容忍「环境变量天然是字符串」。
  DB_MAX_CONNECTIONS: z.coerce.number().int().positive().max(100).optional(),
  // 连接池健壮性覆盖项：均可选，未给的项由 client.ts 的 DEFAULT_POOL_TIMEOUTS 兜底（默认值单一真相源在那）。
  // 非正数 / 超上限一律校验抛错，不静默降级（暴露配错，对齐「不埋雷」）。
  DB_CONNECT_TIMEOUT_SEC: z.coerce.number().int().positive().max(300).optional(),
  DB_IDLE_TIMEOUT_SEC: z.coerce.number().int().positive().max(3600).optional(),
  DB_MAX_LIFETIME_SEC: z.coerce.number().int().positive().max(86_400).optional(),
  DB_STATEMENT_TIMEOUT_MS: z.coerce.number().int().positive().max(600_000).optional(),
  // system 池（维护 / bootstrap / 长任务）的 statement_timeout：与业务 app 池分档，长任务不被 30s 砍（#31）。
  DB_SYSTEM_STATEMENT_TIMEOUT_MS: z.coerce.number().int().positive().max(600_000).optional(),
  DB_IDLE_IN_TX_TIMEOUT_MS: z.coerce.number().int().positive().max(600_000).optional()
});

export type DbEnv = z.infer<typeof DbEnvSchema>;

/**
 * 从环境变量来源（通常是 process.env）校验并构造 DbPoolConfig。
 * 校验失败抛 zod ZodError（由上层 apps/api 启动流程捕获并打印缺失/非法项）。
 */
export function loadDbPoolConfigFromEnv(source: Readonly<Record<string, string | undefined>>): DbPoolConfig {
  const env = DbEnvSchema.parse({
    APP_DATABASE_URL: source["APP_DATABASE_URL"],
    SYSTEM_DATABASE_URL: source["SYSTEM_DATABASE_URL"],
    DB_MAX_CONNECTIONS: source["DB_MAX_CONNECTIONS"],
    DB_CONNECT_TIMEOUT_SEC: source["DB_CONNECT_TIMEOUT_SEC"],
    DB_IDLE_TIMEOUT_SEC: source["DB_IDLE_TIMEOUT_SEC"],
    DB_MAX_LIFETIME_SEC: source["DB_MAX_LIFETIME_SEC"],
    DB_STATEMENT_TIMEOUT_MS: source["DB_STATEMENT_TIMEOUT_MS"],
    DB_SYSTEM_STATEMENT_TIMEOUT_MS: source["DB_SYSTEM_STATEMENT_TIMEOUT_MS"],
    DB_IDLE_IN_TX_TIMEOUT_MS: source["DB_IDLE_IN_TX_TIMEOUT_MS"]
  });
  // 只收集「env 里确实给了」的覆盖项，构成 Partial；缺省项留给 client.ts 的默认值。
  // exactOptionalPropertyTypes：可选属性「要么不存在，要么是确定值」，故用条件展开而非赋 undefined。
  const timeouts: Partial<DbPoolTimeouts> = {
    ...(env.DB_CONNECT_TIMEOUT_SEC !== undefined ? { connectTimeoutSec: env.DB_CONNECT_TIMEOUT_SEC } : {}),
    ...(env.DB_IDLE_TIMEOUT_SEC !== undefined ? { idleTimeoutSec: env.DB_IDLE_TIMEOUT_SEC } : {}),
    ...(env.DB_MAX_LIFETIME_SEC !== undefined ? { maxLifetimeSec: env.DB_MAX_LIFETIME_SEC } : {}),
    ...(env.DB_STATEMENT_TIMEOUT_MS !== undefined ? { statementTimeoutMs: env.DB_STATEMENT_TIMEOUT_MS } : {}),
    ...(env.DB_SYSTEM_STATEMENT_TIMEOUT_MS !== undefined
      ? { systemStatementTimeoutMs: env.DB_SYSTEM_STATEMENT_TIMEOUT_MS }
      : {}),
    ...(env.DB_IDLE_IN_TX_TIMEOUT_MS !== undefined
      ? { idleInTransactionTimeoutMs: env.DB_IDLE_IN_TX_TIMEOUT_MS }
      : {})
  };
  return {
    appDatabaseUrl: env.APP_DATABASE_URL,
    systemDatabaseUrl: env.SYSTEM_DATABASE_URL,
    ...(env.DB_MAX_CONNECTIONS !== undefined ? { maxConnections: env.DB_MAX_CONNECTIONS } : {}),
    // 仅当至少覆盖了一项才带上 timeouts；全缺省时不带该属性（保持与 maxConnections 一致的可选语义）。
    ...(Object.keys(timeouts).length > 0 ? { timeouts } : {})
  };
}
