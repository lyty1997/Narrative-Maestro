/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：组装 API 服务的数据库、领域服务与外部依赖容器。
 */

/**
 * 组合根：启动期把 core 的 PG 客户端 / 事务 helper / service 装配好，注入给 createApp。
 * 这是 apps/api 唯一碰 DB 连接 + Gitea 配置的地方——handler / middleware 只拿装配好的 service。
 *
 * A.08 接线点：project/chapter service 在此装配，并把 apps/api 的 wire mapper 注入作 toSnapshot
 * （core 不 import wire DTO，由边界注入序列化器，使幂等快照与路由出参用同一份映射）。
 * gitRepoProvisioner 注入真 GiteaClient（A.11）；loadGiteaConfigFromEnv 缺 token 即启动期 fail-fast。
 */
import {
  buildSystemDb,
  buildTenantDb,
  createAuthService,
  createChapterService,
  createDbClient,
  createGiteaClient,
  createIdempotentUnitOfWork,
  createPgTransactions,
  createProjectService,
  createRuleService,
  loadContentSafetyService,
  loadDbPoolConfigFromEnv,
  loadGiteaConfigFromEnv
} from "@narrative-maestro/core";
import type {
  AuthService,
  ChapterService,
  DbClient,
  DbClientLogger,
  ProjectService,
  RuleService
} from "@narrative-maestro/core";

import type { AppConfig } from "./config/env.ts";
import { rootLogger } from "./lib/logger.ts";
import {
  chapterPublishResultToVersionResource,
  chapterRecordToResource,
  toChapterConflictCurrent
} from "./lib/wire/chapter-mapper.ts";
import { projectRecordToResource } from "./lib/wire/project-mapper.ts";
import { ruleRecordToResource } from "./lib/wire/rule-mapper.ts";

export interface Container {
  readonly authService: AuthService;
  readonly projectService: ProjectService;
  readonly chapterService: ChapterService;
  readonly ruleService: RuleService;
  readonly dbClient: DbClient; // 仅供优雅关闭（shutdown 时 .close()）持有引用
}

export async function buildContainer(
  config: Readonly<AppConfig>,
  envSource: Readonly<Record<string, string | undefined>>
): Promise<Container> {
  // 内容安全策略是发布硬门禁：配置缺失 / schema 非法必须在建立外部连接前 fail-fast，禁止空表放行。
  const contentSafetyService = loadContentSafetyService();
  // 把 pino rootLogger 适配成 core 的 DbClientLogger 端口（core 不依赖 pino）。两条连接事件经此落结构化日志，
  // 各自可见性边界不同（诚实版，不谎报「强杀必可见」）：
  //   - onnotice(severity≥WARNING) → warn：PG 端警告/错误**通知**可见（修正原 onnotice:()=>{} 静默吞警告）。
  //   - onclose(connId) → debug：连接回收/重连的低信号生命周期。空闲连接被后端强杀/网络抖动时 postgres.js
  //     内部透明重连、仅此 debug 留痕（默认 LOG_LEVEL=info 不打）；正在执行的查询被强杀/断链的错误另经
  //     query reject → service → onError 记 error 可见，不在本路径（#31 可见性加固）。
  const dbLogger: DbClientLogger = {
    debug: (obj, msg) => {
      rootLogger.debug(obj, msg);
    },
    warn: (obj, msg) => {
      rootLogger.warn(obj, msg);
    }
  };
  const dbClient = await createDbClient(loadDbPoolConfigFromEnv(envSource), { logger: dbLogger });
  const tx = createPgTransactions({ client: dbClient, buildTenantDb, buildSystemDb });
  const { withIdempotentUnitOfWork } = createIdempotentUnitOfWork({
    withTenantTransaction: tx.withTenantTransaction,
    // tx3 记失败终态 / 外部副作用补偿的「次级失败」经此上报——绝不静默吞（对齐「不埋雷」规范）。
    // 只结构化记录、不覆盖原始业务错误：让 processing 卡单、孤儿仓补偿失败对运维可见，供对账（#37）兜底。
    onBackgroundError: (context, err) => {
      rootLogger.error(
        {
          event: "idempotency.background_error",
          context,
          err_message: err instanceof Error ? err.message : String(err),
          stack: err instanceof Error ? err.stack : undefined
        },
        "幂等 UoW 后台操作失败"
      );
    }
  });

  const authService = createAuthService({
    withSystemTransaction: tx.withSystemTransaction,
    sessionTtlMs: config.session.ttlMs
  });

  // GiteaClient：一个实例同时实现 GitRepoProvisioner（建仓，项目级）+ GitContentStore（读/提交文件，章节级）。
  // 配置缺 token → loadGiteaConfigFromEnv 抛 ZodError → 启动失败。
  const giteaClient = createGiteaClient(loadGiteaConfigFromEnv(envSource));

  const projectService = createProjectService({
    withTenantTransaction: tx.withTenantTransaction,
    withIdempotentUnitOfWork,
    gitRepoProvisioner: giteaClient,
    // 注入 wire mapper：domain ProjectRecord → JSON-safe wire 快照（首次响应与重放响应同一份映射）。
    toProjectSnapshot: projectRecordToResource
  });

  const chapterService = createChapterService({
    withTenantTransaction: tx.withTenantTransaction,
    withIdempotentUnitOfWork,
    // publish 钩子用同一 GiteaClient 的 GitContentStore 面（读草稿对应文件 + 幂等 commit）。
    gitContentStore: giteaClient,
    contentSafetyService,
    // 版本读（A.11-P4）用同一 GiteaClient 的 GitHistoryReader 面（取 commit message）。
    gitHistoryReader: giteaClient,
    toChapterSnapshot: chapterRecordToResource,
    // 三类乐观锁冲突的 current 由 wire 边界构造；core 只依赖注入的纯 mapper，不反向依赖 API DTO。
    toChapterConflictCurrent,
    // publish 结果 → ChapterVersionResource（幂等快照 + 首次响应同一份映射）。
    toChapterVersionSnapshot: chapterPublishResultToVersionResource
  });

  const ruleService = createRuleService({
    withTenantTransaction: tx.withTenantTransaction,
    withIdempotentUnitOfWork,
    // 同一 mapper 同时作为 create 幂等快照与 revision_conflict current，确保首次/重放/冲突形状一致。
    toRuleSnapshot: ruleRecordToResource
  });

  return { authService, projectService, chapterService, ruleService, dbClient };
}
