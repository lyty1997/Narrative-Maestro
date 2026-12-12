/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：在同一管理事务内核验审核数据、执行迁移并记账。
 */
import { readFile } from "node:fs/promises";
import postgres from "postgres";
import { checkReviewUpgrade, isReviewUpgrade } from "../packages/core/migrations/review-upgrade-preflight.ts";
import { verifyMigrationTarget } from "./lib/migration-target.ts";

const version = process.argv[2];
if (!version || !isReviewUpgrade(version)) throw new Error("未知审核迁移");
const url = process.env["DATABASE_URL"];
if (!url) throw new Error("审核预检缺少迁移管理连接 DATABASE_URL");
const migration = await readFile(`packages/core/migrations/${version}.sql`, "utf8");
const client = postgres(url, { max: 1, onnotice: () => undefined });
try {
  await client.begin(async (tx) => {
    await verifyMigrationTarget(tx, process.argv[3]);
    await checkReviewUpgrade(tx, version);
    await tx.unsafe(migration).simple();
    await tx`insert into nm_meta.schema_migrations(version) values (${version})`;
  });
} finally {
  await client.end();
}
