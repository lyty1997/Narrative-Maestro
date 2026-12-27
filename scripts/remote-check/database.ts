/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：在新建 Linux 来宾内部核对本次临时库的归属，再按同一测试事务逐个迁移。
 */

import { z } from "zod";
import postgres from "postgres";
import { migrateFixture } from "../lib/test-migrations.ts";
import { runTestMigration } from "../lib/test-database-target.ts";

export async function initialize(): Promise<void> {
  const env = z
    .object({
      NM_MARKER: z.string().regex(/^nm521-[a-f0-9]{24}$/u),
      NM_CLUSTER: z.string().regex(/^\d+$/u),
      DATABASE_URL: z.string().regex(/^postgres:\/\/postgres:[a-f0-9]{48}@127\.0\.0\.1\/postgres$/u)
    })
    .parse(process.env);
  const sql = postgres(env.DATABASE_URL, { max: 1, onnotice: () => undefined });
  try {
    const expected = {
      database: "postgres",
      user: "postgres",
      clusterId: env.NM_CLUSTER,
      marker: env.NM_MARKER
    };
    await migrateFixture(
      "/opt/sql",
      (apply) => runTestMigration(sql, expected, apply),
      (s) => s,
      () => false
    );
  } finally {
    await sql.end();
  }
}
