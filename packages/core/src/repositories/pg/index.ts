/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：组装并导出 PostgreSQL 仓储实现集合。
 */

/**
 * PG Repository 工厂（A.05-4）。把绑定到某个事务的 Drizzle 执行器装配成 TenantDb / SystemDb。
 * 注入给 createPgTransactions（A.05-3）：withTenantTransaction → buildTenantDb，withSystemTransaction → buildSystemDb。
 *
 * 边界：buildTenantDb 跑在业务池事务（RLS 真生效）；buildSystemDb 跑在系统池事务（BYPASSRLS，仅 bootstrap/维护/fixture）。
 */
import type { DbTransaction, SystemDb, TenantDb } from "../../db/transaction.ts";
import { PgAuthRepository } from "./auth-repository.ts";
import { PgAutoReviewScanRepository } from "./auto-review-scan-repository.ts";
import { PgAutoReviewProjectionRepository } from "./auto-review-projection-repository.ts";
import { PgWritingAttemptRepository } from "./writing-attempts.ts";
import { PgWritingRepository } from "./writing-repository.ts";
import { PgMaterialRepository } from "./material-repository.ts";
import { PgCatalogRepository } from "./catalog-repository.ts";
import { PgChapterRepository } from "./chapter-repository.ts";
import { PgCliIdentityReader } from "./cli-pair.ts";
import { PgCliRepository } from "./cli-repository.ts";
import { PgChapterVersionRepository } from "./chapter-version-repository.ts";
import { PgConversationRepository } from "./conversation-repository.ts";
import { PgEventStoreRepository } from "./eventstore-repository.ts";
import { PgIdempotencyRepository } from "./idempotency-repository.ts";
import { PgOutlineRepository } from "./outline-repository.ts";
import { PgProjectRepository } from "./project-repository.ts";
import { PgReviewReportRepository } from "./review-report-repository.ts";
import { PgRuleRepository } from "./rule-repository.ts";
import { PgTenantRepository } from "./tenant-repository.ts";
import { PgTenantMemberReader } from "./tenant-member-reader.ts";
import { PgUsageRepository } from "./usage-repository.ts";
import { PgVolumeRepository } from "./volume-repository.ts";

export function buildTenantDb(tx: DbTransaction, materialClock?: () => Date): TenantDb {
  return {
    cli: new PgCliRepository(tx),
    projects: new PgProjectRepository(tx),
    conversations: new PgConversationRepository(tx),
    volumes: new PgVolumeRepository(tx),
    rules: new PgRuleRepository(tx),
    outlines: new PgOutlineRepository(tx),
    chapters: new PgChapterRepository(tx),
    catalog: new PgCatalogRepository(tx),
    writings: new PgWritingRepository(tx),
    writingAttempts: new PgWritingAttemptRepository(tx),
    materials: new PgMaterialRepository(tx, materialClock),
    chapterVersions: new PgChapterVersionRepository(tx),
    reviewReports: new PgReviewReportRepository(tx),
    usage: new PgUsageRepository(tx),
    idempotency: new PgIdempotencyRepository(tx),
    eventStore: new PgEventStoreRepository(tx),
    tenantMembers: new PgTenantMemberReader(tx),
    autoReviewProjection: new PgAutoReviewProjectionRepository(tx)
  };
}

export function buildSystemDb(tx: DbTransaction): SystemDb {
  // 只开放 tenants、auth 与自动审核最小工作集；后者只读且不返回正文。
  // 仍不暴露 project/chapter 仓库——业务写入不能经 BYPASSRLS 系统池绕 RLS（见 SystemDb 注释）。
  return {
    tenants: new PgTenantRepository(tx),
    auth: new PgAuthRepository(tx),
    cliIdentity: new PgCliIdentityReader(tx),
    autoReviewScan: new PgAutoReviewScanRepository(tx)
  };
}

export { PgAuthRepository } from "./auth-repository.ts";
export { PgChapterRepository } from "./chapter-repository.ts";
export { PgChapterVersionRepository } from "./chapter-version-repository.ts";
export { PgConversationRepository } from "./conversation-repository.ts";
export { PgEventStoreRepository } from "./eventstore-repository.ts";
export { PgIdempotencyRepository } from "./idempotency-repository.ts";
export { PgOutlineRepository } from "./outline-repository.ts";
export { PgProjectRepository } from "./project-repository.ts";
export { PgReviewReportRepository } from "./review-report-repository.ts";
export { PgRuleRepository } from "./rule-repository.ts";
export { PgTenantRepository } from "./tenant-repository.ts";
export { PgUsageRepository } from "./usage-repository.ts";
export { PgVolumeRepository } from "./volume-repository.ts";
export { databaseErrorDiagnostic, DraftRevisionConflictError, RepositoryConflictError } from "./errors.ts";
