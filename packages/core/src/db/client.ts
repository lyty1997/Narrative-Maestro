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

// 连接池健壮性调优项（超时/回收）。单位见字段名：Sec=秒，Ms=毫秒（对齐 postgres.js 顶层选项与 PG GUC 的原生单位）。
export interface DbPoolTimeouts {
  // 连不上 DB 时的等待上限：超时即 fail-fast，不让启动/请求无限挂起（postgres.js connect_timeout）。
  readonly connectTimeoutSec: number;
  // 空闲连接回收时限：闲置超时的连接被关闭归还，省内存（2GB 机器友好，postgres.js idle_timeout）。
  readonly idleTimeoutSec: number;
  // 单连接最长存活：到期回收重建，避免长命连接在服务端累积状态/句柄（postgres.js max_lifetime）。
  readonly maxLifetimeSec: number;
  // 单条语句执行上限：超时由 PG 主动中断（statement_timeout GUC），防慢查询拖垮整池。
  readonly statementTimeoutMs: number;
  // 事务内空闲上限：超时由 PG 中断该事务（idle_in_transaction_session_timeout GUC），
  // 防「持锁又占池位的卡单事务」把连接和行锁一起拖死（正是对账 sweeper #37 要兜的场景，这里先从连接层设硬上限）。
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

interface RoleAttributeRow {
  rolsuper: boolean;
  rolbypassrls: boolean;
}

/**
 * 断言「当前连接实际登录成了的角色」属性符合预期，否则抛 RoleAssertionError。
 * 查 current_user 而非写死角色名：直接验证「这个池连成了谁」，连 URL 配错角色也能抓到。
 */
export async function assertRoleAttributes(
  sql: Sql,
  expected: Readonly<RoleAttributeRow>,
  poolLabel: string
): Promise<void> {
  const rows = await sql<RoleAttributeRow[]>`
    SELECT rolsuper, rolbypassrls FROM pg_roles WHERE rolname = current_user
  `;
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
export async function createDbClient(config: Readonly<DbPoolConfig>): Promise<DbClient> {
  const max = config.maxConnections ?? 10;
  // 合并「默认 + 逐项覆盖」：默认值单一来源于 DEFAULT_POOL_TIMEOUTS，env/测试只覆盖需要的项。
  const timeouts: DbPoolTimeouts = { ...DEFAULT_POOL_TIMEOUTS, ...config.timeouts };

  // 两池共享同一套健壮性选项，仅 application_name 各异——让 pg_stat_activity 能区分连接来自哪个池，
  // 排障时「谁在跑长事务 / 谁占满了连接」一眼可辨（可见性即「不埋雷」）。
  // onnotice 抑制 NOTICE 噪音；postgres.js 默认会把 RAISE NOTICE 打到 stderr。
  const buildOptions = (applicationName: string): postgres.Options<Record<string, never>> => ({
    max,
    connect_timeout: timeouts.connectTimeoutSec,
    idle_timeout: timeouts.idleTimeoutSec,
    max_lifetime: timeouts.maxLifetimeSec,
    onnotice: () => {
      /* 抑制 NOTICE 日志噪音 */
    },
    // connection：连接建立时下发的 GUC，等价于每条新连接开头执行一次 SET。
    connection: {
      application_name: applicationName,
      statement_timeout: timeouts.statementTimeoutMs,
      idle_in_transaction_session_timeout: timeouts.idleInTransactionTimeoutMs
    }
  });

  const app = postgres(config.appDatabaseUrl, buildOptions("nm-app"));
  const system = postgres(config.systemDatabaseUrl, buildOptions("nm-system"));
  const close = async (): Promise<void> => {
    await Promise.allSettled([app.end(), system.end()]);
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
