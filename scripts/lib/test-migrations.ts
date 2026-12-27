/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：由各测试环境提供已核对归属的事务，共用原迁移顺序、预检、回填与账本。
 */

import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import type postgres from "postgres";

type Apply = (tx: postgres.TransactionSql) => Promise<void>;

export async function migrateFixture(
  directory: string,
  transaction: (apply: Apply) => Promise<void>,
  mapRoles: (sql: string) => string,
  shouldStop: () => boolean
): Promise<void> {
  const [{ checkReviewUpgrade, isReviewUpgrade }, { backfillAutoReviewWorkset }] = await Promise.all([
    import("../../packages/core/migrations/review-upgrade-preflight.ts"),
    import("../../packages/core/migrations/auto-review-workset-backfill.ts")
  ]);
  await transaction(async (tx) => {
    await tx`CREATE SCHEMA IF NOT EXISTS nm_meta`;
    await tx`CREATE TABLE IF NOT EXISTS nm_meta.schema_migrations (version text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())`;
  });
  const files = (await readdir(directory))
    .filter((name) => /^\d{4}_.+\.sql$/u.test(name) && !name.endsWith(".down.sql"))
    .sort();
  if (!files.length) throw new Error("未找到数据库迁移文件");
  for (const file of files) {
    if (shouldStop()) throw new Error("数据库测试已中止");
    const version = file.slice(0, -4);
    const migration = mapRoles(await readFile(join(directory, file), "utf8"));
    await transaction(async (tx) => {
      if (isReviewUpgrade(version)) await checkReviewUpgrade(tx, version);
      if (version === "0018_auto_review_workset") {
        await tx`LOCK TABLE projects, event_store IN SHARE MODE`;
        await tx`SELECT set_config('nm.review_workset_backfill', '1', true)`;
      }
      await tx.unsafe(migration).simple();
      if (version === "0018_auto_review_workset") await backfillAutoReviewWorkset(tx);
      await tx`INSERT INTO nm_meta.schema_migrations(version) VALUES (${version})`;
    });
  }
}
