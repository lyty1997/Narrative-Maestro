/**
 * 组合根：启动期把 core 的 PG 客户端 / 事务 helper / service 装配好，注入给 createApp。
 * 这是 apps/api 唯一碰 DB 连接的地方——handler / middleware 只拿装配好的 service，不自己建连接。
 * A.08 路由接入时，这里再加 projectService / chapterService（注入 wire mapper 作 toSnapshot）。
 */
import {
  buildSystemDb,
  buildTenantDb,
  createAuthService,
  createDbClient,
  createPgTransactions,
  loadDbPoolConfigFromEnv
} from "@narrative-maestro/core";
import type { AuthService, DbClient } from "@narrative-maestro/core";

import type { AppConfig } from "./config/env.ts";

export interface Container {
  readonly authService: AuthService;
  readonly dbClient: DbClient; // 仅供优雅关闭（shutdown 时 .close()）持有引用
}

export async function buildContainer(
  config: Readonly<AppConfig>,
  envSource: Readonly<Record<string, string | undefined>>
): Promise<Container> {
  const dbClient = await createDbClient(loadDbPoolConfigFromEnv(envSource));
  const tx = createPgTransactions({ client: dbClient, buildTenantDb, buildSystemDb });
  const authService = createAuthService({
    withSystemTransaction: tx.withSystemTransaction,
    sessionTtlMs: config.session.ttlMs
  });
  return { authService, dbClient };
}
