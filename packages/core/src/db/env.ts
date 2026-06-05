/**
 * DB 连接环境变量的统一校验层（§5.3 + TS 规范「环境变量禁止直接 process.env，必须走统一校验层」）。
 * 用 zod 在系统边界把字符串校验/收窄成强类型 DbPoolConfig；调用方（apps/api）把 process.env 整包传进来，
 * 让 process.env 的读取只发生在边界、且必经校验，core 本身不直接碰 node 全局。
 */
import { z } from "zod";

import type { DbPoolConfig } from "./client.ts";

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
  DB_MAX_CONNECTIONS: z.coerce.number().int().positive().max(100).optional()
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
    DB_MAX_CONNECTIONS: source["DB_MAX_CONNECTIONS"]
  });
  return {
    appDatabaseUrl: env.APP_DATABASE_URL,
    systemDatabaseUrl: env.SYSTEM_DATABASE_URL,
    // exactOptionalPropertyTypes：可选属性「要么不存在，要么是确定值」，故用条件展开而非赋 undefined。
    ...(env.DB_MAX_CONNECTIONS !== undefined ? { maxConnections: env.DB_MAX_CONNECTIONS } : {})
  };
}
