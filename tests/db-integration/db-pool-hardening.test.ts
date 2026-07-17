/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：使用真实 PostgreSQL 验证数据库连接池安全与关闭边界的事务、权限与回归边界。
 */

/**
 * #31 连接池加固·真 PG 集成验证：需 docker PG + db:migrate + db:roles，用 `pnpm test:db` 跑。
 *
 * 覆盖四件运行时行为（纯单测证不了，必须真 PG）：
 *   1) app 池慢查询超过 statement_timeout → 被 PG 主动中断（SQLSTATE 57014），且**连接归还**后仍可用——
 *      故意把 maxConnections 设为 1：若超时的连接没被归还，紧接着的查询会拿不到连接而挂起（vitest 超时即失败），
 *      能真判「不拖垮池」。
 *   2) statement_timeout 分档：同一条 pg_sleep，app 池（严格）被砍、system 池（宽松）放行——长任务不被业务 30s 砍。
 *   3) onnotice 端到端 wiring：注入 spy logger + 触发 PG RAISE WARNING，断言 logger.warn 收到 db.pool.notice——
 *      证明 buildOptions 真把 handlers.onnotice 挂进了 postgres() 选项（删掉该行此用例即红，守回归）。
 *   4) idle_in_transaction_session_timeout：事务内客户端空闲超阈 → PG 以 25P03 中止事务——守这道「持锁又占池位」
 *      连接层兜底旋钮的回归（删掉下发或把单位当秒都是合法 TS，唯此行为用例能拦）。
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { createDbClient, loadDbPoolConfigFromEnv } from "@narrative-maestro/core";
import type { DbClient, DbClientLogger } from "@narrative-maestro/core";

// 双池连接串来自 env（beforeAll 前就绪）；各用例按需覆盖 timeouts。
const base = loadDbPoolConfigFromEnv(process.env);

let client: DbClient;

beforeAll(async () => {
  // app=200ms（触发超时用），system=5min（宽松，放行 0.4s 查询）。maxConnections=1 让「连接归还」可判。
  client = await createDbClient({
    appDatabaseUrl: base.appDatabaseUrl,
    systemDatabaseUrl: base.systemDatabaseUrl,
    maxConnections: 1,
    timeouts: { statementTimeoutMs: 200, systemStatementTimeoutMs: 300_000 }
  });
});

afterAll(async () => {
  await client.close();
});

describe("#31 连接池加固（真 PG）", () => {
  it("app 池慢查询超过 statement_timeout → 57014 中断，连接归还后仍可用（池不被拖垮）", async () => {
    // pg_sleep(2) 会在 200ms 就被 statement_timeout 砍，实际只等约 200ms（sleep 参数只是永不到达的上界）。
    await expect(client.app`select pg_sleep(2)`).rejects.toMatchObject({ code: "57014" });
    // maxConnections=1：这条能返回，即证明上一条超时后连接已归还、池未被那条跑飞查询占死。
    const rows = await client.app<{ ok: number }[]>`select 1 as ok`;
    expect(rows[0]?.ok).toBe(1);
  });

  it("statement_timeout 分档：同一 0.4s 查询，app 池(200ms)被砍、system 池(5min)放行", async () => {
    await expect(client.app`select pg_sleep(0.4)`).rejects.toMatchObject({ code: "57014" });
    // system 池宽松（5min >> 0.4s）：查询完整执行并返回哨兵值，证明长任务未被业务超时砍掉。
    const rows = await client.system<{ ok: number }[]>`select pg_sleep(0.4), 1 as ok`;
    expect(rows[0]?.ok).toBe(1);
  });

  it("onnotice 端到端：PG RAISE WARNING → 注入的 logger.warn 收到 db.pool.notice（守 wiring 回归）", async () => {
    // spy logger：只收集 warn 结构化字段，用于断言 buildOptions→postgres() 的 onnotice 接线真生效。
    const warnCalls: Readonly<Record<string, unknown>>[] = [];
    const spy: DbClientLogger = {
      debug: () => {
        /* 忽略连接生命周期 debug */
      },
      warn: (obj) => {
        warnCalls.push(obj);
      }
    };
    const c = await createDbClient(
      {
        appDatabaseUrl: base.appDatabaseUrl,
        systemDatabaseUrl: base.systemDatabaseUrl,
        maxConnections: 1
      },
      { logger: spy }
    );
    try {
      // plpgsql RAISE WARNING 产生 severity=WARNING 的 NoticeResponse → onnotice → logger.warn。
      // 用 .unsafe（简单查询协议）跑 DO 块，避开 DO 不可预处理的坑。
      await c.app.unsafe("DO $$ BEGIN RAISE WARNING 'nm31 wiring probe'; END $$");
      expect(
        warnCalls.some(
          (o) => o["event"] === "db.pool.notice" && o["severity"] === "WARNING" && o["pool"] === "nm-app"
        )
      ).toBe(true);
    } finally {
      await c.close();
    }
  });

  it("idle_in_transaction_session_timeout：事务内空闲超阈 → 连接被终止（守旋钮回归，对照钉因果）", async () => {
    // 短 idle 阈值的 client：事务内空闲 800ms > 300ms 阈 → PG 发 FATAL(25P03) 并关连接。
    // 因超时发生在「事务空闲」瞬间（无在途查询），postgres.js 对下一条查询 surface 的是 CONNECTION_CLOSED（socket 已关），
    // 而非 25P03 SQLSTATE。故失败用例只断言「事务被中止（begin reject）」，把「确因该旋钮而非无关原因」交给下方对照钉死。
    const shortIdle = await createDbClient({
      appDatabaseUrl: base.appDatabaseUrl,
      systemDatabaseUrl: base.systemDatabaseUrl,
      maxConnections: 1,
      // statement_timeout 留默认（大），确保命中的是 idle-in-tx 而非语句超时。
      timeouts: { idleInTransactionTimeoutMs: 300 }
    });
    try {
      await expect(
        shortIdle.app.begin(async (sql) => {
          await sql`select 1`;
          // 客户端定时器制造「事务内空闲」（非 pg_sleep——那是活跃查询，只会撞 statement_timeout 57014）。
          await new Promise<void>((resolve) => {
            setTimeout(resolve, 800);
          });
          await sql`select 1`; // 事务已被 PG 中止、连接已关，此处应失败。
        })
      ).rejects.toThrow();
    } finally {
      await shortIdle.close();
    }

    // 对照：同样 800ms 事务内空闲，但 idle 阈=默认 60s（module client）→ 连接存活、事务提交成功。
    // 二者唯一差异是 idleInTransactionTimeoutMs，故上面的失败可归因到该旋钮，而非「任何原因的连接死亡」。
    const ok = await client.app.begin(async (sql) => {
      await sql`select 1`;
      await new Promise<void>((resolve) => {
        setTimeout(resolve, 800);
      });
      const rows = await sql<{ ok: number }[]>`select 1 as ok`;
      return rows[0]?.ok;
    });
    expect(ok).toBe(1);
  });
});
