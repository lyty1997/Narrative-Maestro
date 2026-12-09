/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：在同一管理事务内核验审核数据、执行迁移并记账。
 */
import { readFile } from "node:fs/promises";
import postgres from "postgres";
import { checkReviewUpgrade } from "../packages/core/migrations/review-upgrade-preflight.ts";

const version = process.argv[2];
if (
  version !== "0014_review_report_basis" &&
  version !== "0017_review_upgrade_boundary" &&
  version !== "0019_legacy_review_unresolved"
)
  throw new Error("未知审核迁移");
const url = process.env["DATABASE_URL"];
if (!url) throw new Error("审核预检缺少迁移管理连接 DATABASE_URL");
const migration = await readFile(`packages/core/migrations/${version}.sql`, "utf8");
const client = postgres(url, { max: 1, onnotice: () => undefined });
try {
  await client.begin(async (tx) => {
    const [target] = await tx`select current_database() as name, current_user as owner,
       system_identifier::text || '/' || (select oid from pg_database where datname=current_database())::text as identity from pg_control_system()`;
    if (
      target?.["identity"] !== process.argv[3] ||
      target?.["name"] !== (process.env["POSTGRES_DB"] ?? "narrative_maestro") ||
      target?.["owner"] !== (process.env["POSTGRES_USER"] ?? "narrative")
    )
      throw new Error("审核迁移管理连接与目标库不符");
    await checkReviewUpgrade(tx);
    await tx.unsafe(migration).simple();
    await tx`insert into nm_meta.schema_migrations(version) values (${version})`;
  });
} finally {
  await client.end();
}
