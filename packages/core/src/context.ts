/**
 * 服务端内部上下文与基础类型（传输无关）。
 * 对齐 `docs/backend/data/repository-and-transaction-contract.md §3`。
 *
 * ID 策略（决策）：全栈 `UUIDv7 = string`，不引入 branded type。下方 *Id 别名只为可读性，
 * 全部等价于 string，零运行时、零转换；后续若要防混用可非破坏升级为 branded。
 */
import type { OperationType, UUIDv7 } from "@narrative-maestro/shared";

// ── ID 别名（全等于 UUIDv7 = string）──────────────────────────────────────
export type TenantId = UUIDv7;
export type UserId = UUIDv7;
export type ProjectId = UUIDv7;
export type ChapterId = UUIDv7;
export type VolumeId = UUIDv7;
export type RuleId = UUIDv7;
export type OutlineId = UUIDv7;
export type StoryArcId = UUIDv7;

// ── 上下文对象 ─────────────────────────────────────────────────────────────
// RequestContext（§3.1）：每个 HTTP request 一进 Hono 即生成。
export interface RequestContext {
  requestId: string;
  traceId: string;
  startedAt: Date;
  routeScope?: string; // 仅日志/观测用途，与幂等 operation_type 无关（F9 后两者彻底分开）
}

// TenantContext（§3.2）：认证成功后由 Auth boundary 推导；服务端内部类型，前端不构造、不接收。
export interface TenantContext {
  tenantId: TenantId;
  userId: UserId;
}

// 写命令统一上下文（F9）：传输无关；HTTP method/route 不进入 service。
// operationType 是幂等唯一作用域与 request_hash 的权威来源；idempotencyKey 的 scope 前缀须等于它。
export interface CommandContext {
  operationType: OperationType;
  idempotencyKey: string;
}

// ── 分页（domain 层；wire 层的 cursor/next_cursor/has_more 由 apps/api 边界映射）──
export type Cursor = string;

export interface PageQuery {
  cursor?: Cursor;
  limit: number;
}

export interface Page<T> {
  items: readonly T[];
  nextCursor: Cursor | null;
}
