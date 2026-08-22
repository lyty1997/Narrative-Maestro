/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：集中封装经审查的参数化原生 SQL 查询。
 */

/**
 * 受控 raw SQL 白名单（§9）。Drizzle 表达不了 PG session variable，故 SET LOCAL 这类原语集中在此唯一落点，
 * 业务层与 handler 一律禁止拼 SQL。
 */
import { sql } from "drizzle-orm";
import type { SQL } from "drizzle-orm";

import { UuidSchema } from "@narrative-maestro/shared";

import type { TenantContext } from "../context.ts";

// 能执行一条 drizzle SQL 的最小执行器（Drizzle db 或其事务对象都满足；解耦于具体事务类型，便于注入测试）。
export interface SqlExecutor {
  execute(query: SQL): Promise<unknown>;
}

/**
 * 在「当前事务」内设置 RLS 会话变量 app.tenant_id / app.user_id。
 *
 * 用 set_config(name, value, is_local=true) 而非 `SET LOCAL ... = ...`：前者能把值作为 bind 参数传入，
 * 彻底杜绝字符串拼接注入；is_local=true 等价 SET LOCAL —— 仅当前事务有效，事务结束自动清空，
 * 连接归还连接池后不会把租户上下文串给下一个请求。必须在一个已开启的事务（同一连接）里调用。
 *
 * UUID 字面校验复用 shared 的 UuidSchema（单一 UUID 真相源，避免与 API 边界口径漂移）——
 * tenantId/userId 直达 SQL 前的最后一道防注入兜底（即便上游已校验，这里仍兜底）。
 */
export async function setTenantSession(executor: SqlExecutor, ctx: Readonly<TenantContext>): Promise<void> {
  if (!UuidSchema.safeParse(ctx.tenantId).success) {
    throw new Error(`setTenantSession：tenantId 不是合法 UUID（${ctx.tenantId}）`);
  }
  if (!UuidSchema.safeParse(ctx.userId).success) {
    throw new Error(`setTenantSession：userId 不是合法 UUID（${ctx.userId}）`);
  }
  // ${} 在 drizzle 模板里成为 bind 参数（$1/$2），不拼进 SQL 文本。
  await executor.execute(
    sql`select set_config('app.tenant_id', ${ctx.tenantId}, true), set_config('app.user_id', ${ctx.userId}, true)`
  );
}

/**
 * 为当前事务收紧单条 PostgreSQL 语句的执行上限。仅用 bind 参数调用 set_config，避免动态 SET 拼接。
 * Writer shutdown 依赖该局部上限让无法由 Repository 直接 cancel 的在途语句有界返回。
 */
export async function setLocalStatementTimeout(executor: SqlExecutor, timeoutMs: number): Promise<void> {
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1) {
    throw new RangeError("transaction statementTimeoutMs 必须是正安全整数");
  }
  await executor.execute(sql`select set_config('statement_timeout', ${`${String(timeoutMs)}ms`}, true)`);
}
