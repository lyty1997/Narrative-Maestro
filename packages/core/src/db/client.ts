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

// 双池连接配置（由 env.ts 从环境变量校验后构造；测试可直接注入纯对象）。
export interface DbPoolConfig {
  readonly appDatabaseUrl: string;
  readonly systemDatabaseUrl: string;
  readonly maxConnections?: number;
}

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
  // onnotice 抑制 NOTICE 噪音；postgres.js 默认会把 RAISE NOTICE 打到 stderr。
  const app = postgres(config.appDatabaseUrl, {
    max,
    onnotice: () => {
      /* 抑制 NOTICE 日志噪音 */
    }
  });
  const system = postgres(config.systemDatabaseUrl, {
    max,
    onnotice: () => {
      /* 抑制 NOTICE 日志噪音 */
    }
  });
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
