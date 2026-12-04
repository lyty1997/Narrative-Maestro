/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：创建 PostgreSQL 业务池与系统池并管理连接生命周期。
 */

/**
 * 业务池 / 系统池双连接初始化 + 启动期角色断言（§5.3「RLS 绕过机制」的代码落地）。
 *
 * 为什么是两个物理池，而不是「一个连接里临时切角色」：
 *   - app_user（NOSUPERUSER NOBYPASSRLS）承载所有业务事务，FORCE RLS 对它真生效 —— 跨租户读写会被 PG 拒绝。
 *   - system_role（NOSUPERUSER BYPASSRLS）只用于登录期 bootstrap / 维护 / 测试 fixture（那时还没 tenantId）。
 *   - 两个池物理隔离，使「业务代码以 BYPASSRLS 身份裸奔」成为不可能，而非「靠每次记得切角色」的脆弱纪律。
 *   - 类比：app 池是用户态进程（受页表/权限约束），system 池是受控的内核态入口。
 *
 * 启动硬断言：建池后立刻查 current_user 的 rolsuper / rolbypassrls，与预期不符就抛错拒绝启动 ——
 *   把「DATABASE_URL 配错角色导致 RLS 整体失效」从「线上跨租户泄漏」提前暴露成「进程根本起不来」。
 */
import postgres from "postgres";
import type { Sql } from "postgres";
import { sql as drizzleSql } from "drizzle-orm";
import type { DbTransaction } from "./transaction.ts";

// 连接池健壮性调优项（超时/回收）。单位见字段名：Sec=秒，Ms=毫秒（对齐 postgres.js 顶层选项与 PG GUC 的原生单位）。
export interface DbPoolTimeouts {
  // 连不上 DB 时的等待上限：超时即 fail-fast，不让启动/请求无限挂起（postgres.js connect_timeout）。
  readonly connectTimeoutSec: number;
  // 空闲连接回收时限：闲置超时的连接被关闭归还，省内存（2GB 机器友好，postgres.js idle_timeout）。
  readonly idleTimeoutSec: number;
  // 单连接最长存活：到期回收重建，避免长命连接在服务端累积状态/句柄（postgres.js max_lifetime）。
  readonly maxLifetimeSec: number;
  // 【app/业务池】单条语句执行上限：超时由 PG 主动中断（statement_timeout GUC），防慢查询拖垮整池。
  // 取严格值——保护用户可感延迟与池容量；system 池的长任务另走 systemStatementTimeoutMs（见下，#31 分档）。
  readonly statementTimeoutMs: number;
  // 【system 池】维护 / bootstrap / 长任务（如对账 sweeper #37）的 statement_timeout：取宽松值，
  // 不被业务的 30s 砍。长任务落在 BYPASSRLS 的系统池，与用户可感的业务写事务分档（#31 验收项 3）。
  readonly systemStatementTimeoutMs: number;
  // 事务内空闲上限：超时由 PG 中断该事务（idle_in_transaction_session_timeout GUC），
  // 防「持锁又占池位的卡单事务」把连接和行锁一起拖死（正是对账 sweeper #37 要兜的场景，这里先从连接层设硬上限）。
  // 两池同值——无论 app 还是 system，都不该「开着事务空转持锁」，故不随 statement_timeout 分档。
  readonly idleInTransactionTimeoutMs: number;
}

// 双池连接配置（由 env.ts 从环境变量校验后构造；测试可直接注入纯对象）。
export interface DbPoolConfig {
  readonly appDatabaseUrl: string;
  readonly systemDatabaseUrl: string;
  readonly maxConnections?: number;
  // 逐项可选覆盖；未给的项由下方 DEFAULT_POOL_TIMEOUTS 兜底（默认值单一真相源）。
  readonly timeouts?: Partial<DbPoolTimeouts>;
}

// 连接池健壮性默认值——单一真相源。env 可逐项覆盖（见 env.ts），最终并入 2GB 机器调优文档
// docs/cross-cutting/ops-deployment.md（待建）。选值偏保守：宁可中断异常长的请求，也不让它拖垮整池。
const DEFAULT_POOL_TIMEOUTS: DbPoolTimeouts = {
  connectTimeoutSec: 10,
  idleTimeoutSec: 30,
  maxLifetimeSec: 1800,
  statementTimeoutMs: 30_000,
  // system 池宽松 5min：维护 / bootstrap / 长任务不被业务 30s 砍，但仍有有限上限兜底（不设 0/无限，防卡死查询长占连接）。
  systemStatementTimeoutMs: 300_000,
  idleInTransactionTimeoutMs: 60_000
};

// 角色断言失败：安全门，必须阻断启动，绝不降级继续。
export class RoleAssertionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RoleAssertionError";
  }
}

// 双池句柄；close() 在进程关闭时释放连接（资源安全：长生命周期 DB client 必须可关闭）。
export interface DbClient {
  readonly app: Sql;
  readonly system: Sql;
  close: () => Promise<void>;
}

interface CloseableDbPool {
  end(): Promise<unknown>;
}

/**
 * 关闭全部池后再汇总失败：不能因第一个 reject 跳过另一个池，也不能把 rejected 结果静默当成功。
 * 单侧失败保留原 Error；双侧失败用 AggregateError 同时暴露两个根因，供 server 记录并 exit(1)。
 */
export async function closeDbPools(pools: readonly CloseableDbPool[]): Promise<void> {
  const settled = await Promise.allSettled(pools.map((pool) => pool.end()));
  const errors = settled.flatMap((result) => {
    if (result.status === "fulfilled") return [];
    return [result.reason instanceof Error ? result.reason : new Error(String(result.reason))];
  });
  if (errors.length === 1) {
    const error = errors[0];
    if (error !== undefined) throw error;
  }
  if (errors.length > 1) throw new AggregateError(errors, "多个 DB 连接池关闭失败");
}

/**
 * 结构化日志端口（#31 连接事件可见性）：core 不依赖具体日志库（pino 在 apps/api），
 * 只声明连接池事件所需的最小方法。形态对齐 pino——先结构化字段对象、再人读消息。
 * apps/api 组合根用 rootLogger 适配后经 createDbClient 注入。
 */
export interface DbClientLogger {
  readonly debug: (obj: Readonly<Record<string, unknown>>, msg: string) => void;
  readonly warn: (obj: Readonly<Record<string, unknown>>, msg: string) => void;
}

// 无操作 logger：仅兜「未注入 logger」的测试/边界场景。生产由 container.ts（唯一 createDbClient 调用点）必定注入真
// logger，使连接事件不被静默吞掉——不埋雷。
const NOOP_DB_LOGGER: DbClientLogger = {
  debug: () => {
    /* no-op */
  },
  warn: () => {
    /* no-op */
  }
};

// 值得上报的 PG 通知 severity（postgres.js Notice 的非本地化 V 字段值）：只放行「警告及以上」到 logger.warn，
// 常规 NOTICE/INFO/LOG/DEBUG 抑制（避免噪音、不狼来了）。修正原 onnotice:()=>{} 把 PG 端警告一并埋掉的问题。
const NOTABLE_NOTICE_SEVERITIES: ReadonlySet<string> = new Set(["WARNING", "ERROR", "FATAL", "PANIC"]);

// 提取 postgres.js Options 里我们要接的两个连接事件回调（onnotice / onclose），成纯函数便于单测。
interface PoolEventHandlers {
  readonly onnotice: (notice: Record<string, string>) => void;
  readonly onclose: (connId: number) => void;
}

/**
 * 构造某个池的连接事件处理器（#31 可见性加固）：
 * - onnotice：只把 severity≥WARNING 的 PG 通知转 logger.warn（含 SQLSTATE code / message），其余抑制。
 *   postgres.js 的 Notice 是 { [field]: string }，severity 取非本地化 V 字段、缺失回退本地化 S 字段。
 * - onclose：postgres.js 公开 API 只回 connId、拿不到关闭原因，故按 debug 记录连接生命周期，不谎报为 error。
 *   真正的连接错误（后端强杀正在执行的查询）会 reject 到调用方、经 service→onError 记 error，不在此路径。
 */
export function createPoolEventHandlers(logger: DbClientLogger, poolLabel: string): PoolEventHandlers {
  return {
    onnotice: (notice) => {
      const severity = notice["severity"] ?? notice["severity_local"] ?? "UNKNOWN";
      if (!NOTABLE_NOTICE_SEVERITIES.has(severity)) {
        return; // 常规通知抑制，不落日志噪音。
      }
      logger.warn(
        {
          event: "db.pool.notice",
          pool: poolLabel,
          severity,
          code: notice["code"],
          noticeMessage: notice["message"]
        },
        "PG 连接通知（WARNING 及以上）"
      );
    },
    onclose: (connId) => {
      logger.debug(
        { event: "db.pool.connection_closed", pool: poolLabel, connId },
        "DB 连接关闭（回收 / 重连）"
      );
    }
  };
}

interface RoleAttributeRow extends Record<string, unknown> {
  rolsuper: boolean;
  rolbypassrls: boolean;
}

/**
 * 断言「当前连接实际登录成了的角色」属性符合预期，否则抛 RoleAssertionError。
 * 查 current_user 而非写死角色名：直接验证「这个池连成了谁」，连 URL 配错角色也能抓到。
 */
export async function assertRoleAttributes(
  executor: Sql | DbTransaction,
  expected: Readonly<RoleAttributeRow>,
  poolLabel: string
): Promise<void> {
  const query = "SELECT rolsuper, rolbypassrls FROM pg_roles WHERE rolname = current_user";
  const rows =
    typeof executor === "function"
      ? await executor.unsafe<RoleAttributeRow[]>(query)
      : await executor.execute<RoleAttributeRow>(drizzleSql.raw(query));
  const row = rows[0];
  if (row === undefined) {
    throw new RoleAssertionError(`${poolLabel}：无法读取 current_user 角色属性（连接异常或角色缺失）`);
  }
  if (row.rolsuper !== expected.rolsuper || row.rolbypassrls !== expected.rolbypassrls) {
    throw new RoleAssertionError(
      `${poolLabel}角色属性不符：期望 rolsuper=${String(expected.rolsuper)} rolbypassrls=${String(expected.rolbypassrls)}，` +
        `实测 rolsuper=${String(row.rolsuper)} rolbypassrls=${String(row.rolbypassrls)} —— ` +
        `多半是 DATABASE_URL 指向了错误角色，拒绝启动以防 RLS 失效。`
    );
  }
}

/**
 * 建立双池并跑启动断言。任一断言失败：先关掉已建的池再抛错（不泄漏连接）。
 * 业务池断言 NOSUPERUSER NOBYPASSRLS；系统池断言 NOSUPERUSER BYPASSRLS。
 */
export async function createDbClient(
  config: Readonly<DbPoolConfig>,
  deps: Readonly<{ logger?: DbClientLogger }> = {}
): Promise<DbClient> {
  // 未注入 logger 时回退 no-op（测试/边界）；生产由 container.ts 注入真 logger，使连接事件可见。
  const logger = deps.logger ?? NOOP_DB_LOGGER;
  const max = config.maxConnections ?? 10;
  // 合并「默认 + 逐项覆盖」：默认值单一来源于 DEFAULT_POOL_TIMEOUTS，env/测试只覆盖需要的项。
  const timeouts: DbPoolTimeouts = { ...DEFAULT_POOL_TIMEOUTS, ...config.timeouts };

  // 两池共享大部分健壮性选项，仅 application_name 与 statement_timeout 各异（#31 分档：app 严格 / system 宽松）。
  // application_name 让 pg_stat_activity 区分连接来自哪个池，排障时「谁在跑长事务 / 谁占满连接」一眼可辨。
  // onnotice/onclose 走注入 logger（见 createPoolEventHandlers）：连接事件可见、不静默吞（不埋雷）。
  const buildOptions = (
    applicationName: string,
    statementTimeoutMs: number
  ): postgres.Options<Record<string, never>> => {
    const handlers = createPoolEventHandlers(logger, applicationName);
    return {
      max,
      connect_timeout: timeouts.connectTimeoutSec,
      idle_timeout: timeouts.idleTimeoutSec,
      max_lifetime: timeouts.maxLifetimeSec,
      onnotice: handlers.onnotice,
      onclose: handlers.onclose,
      // connection：连接建立时下发的 GUC，等价于每条新连接开头执行一次 SET。
      connection: {
        application_name: applicationName,
        statement_timeout: statementTimeoutMs,
        idle_in_transaction_session_timeout: timeouts.idleInTransactionTimeoutMs
      }
    };
  };

  // app 池用严格 statementTimeoutMs（业务）；system 池用宽松 systemStatementTimeoutMs（维护/长任务，#31 分档）。
  const app = postgres(config.appDatabaseUrl, buildOptions("nm-app", timeouts.statementTimeoutMs));
  const system = postgres(
    config.systemDatabaseUrl,
    buildOptions("nm-system", timeouts.systemStatementTimeoutMs)
  );
  const close = async (): Promise<void> => {
    await closeDbPools([app, system]);
  };
  try {
    await assertRoleAttributes(app, { rolsuper: false, rolbypassrls: false }, "业务池(app_user)");
    await assertRoleAttributes(system, { rolsuper: false, rolbypassrls: true }, "系统池(system_role)");
  } catch (err) {
    await close();
    throw err;
  }
  return { app, system, close };
}
