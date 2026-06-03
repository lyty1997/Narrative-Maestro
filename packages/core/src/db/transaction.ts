/**
 * 事务 helper 与 Repository 工厂边界（§5 / §7.2）。本文件只给类型签名，PG 实现在 A.05。
 *
 * 核心约束：所有业务库访问都在 withTenantTransaction 内完成，事务里先 SET LOCAL app.tenant_id/app.user_id
 * （RLS 上下文），再创建只绑定本事务的 Repository 工厂（TenantDb）。Repository 不再单独接收裸 db。
 */
import type { CommandContext, TenantContext } from "../context.ts";
import type { ChapterRepository } from "../repositories/chapter-repository.ts";
import type { EventStoreRepository } from "../repositories/eventstore-repository.ts";
import type { IdempotencyRepository } from "../repositories/idempotency-repository.ts";
import type { ProjectRepository } from "../repositories/project-repository.ts";
import type { TenantRepository } from "../repositories/tenant-repository.ts";
import type { UsageRepository } from "../repositories/usage-repository.ts";

// 绑定到单一事务 + RLS ctx 的 Repository 工厂（§5.2）。
export interface TenantDb {
  projects: ProjectRepository;
  chapters: ChapterRepository;
  usage: UsageRepository;
  idempotency: IdempotencyRepository;
  eventStore: EventStoreRepository;
}

// 系统事务：仅 migration / maintenance / 测试 fixture（§5.3），不绕 RLS 跑普通业务。
export interface SystemDb {
  tenants: TenantRepository;
  projects: ProjectRepository;
  chapters: ChapterRepository;
}

export type TenantTransactionFn<T> = (tx: TenantDb) => Promise<T>;
export type SystemTransactionFn<T> = (tx: SystemDb) => Promise<T>;

// withTenantTransaction（§5.1）：开事务 → SET LOCAL RLS → 建 TenantDb → commit/rollback。
export type WithTenantTransaction = <T>(ctx: TenantContext, fn: TenantTransactionFn<T>) => Promise<T>;

// withSystemTransaction（§5.3）。
export type WithSystemTransaction = <T>(fn: SystemTransactionFn<T>) => Promise<T>;

// 幂等 UoW 的 opts：CommandContext（operationType + idempotencyKey）+ service 算好的 requestHash。
export type IdempotentCommandContext = CommandContext & { requestHash: string };

// withIdempotentUnitOfWork（§7.2）：begin/replay/conflict/in_progress 判定 + markSucceeded/Failed 由它统一拥有；
// 回调只承载业务校验 + Repository 写 + eventStore.append（同一 PG 事务原子提交）。
export type WithIdempotentUnitOfWork = <T>(
  ctx: TenantContext,
  opts: IdempotentCommandContext,
  fn: TenantTransactionFn<T>
) => Promise<T>;
