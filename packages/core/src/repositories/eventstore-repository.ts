/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：定义EventStore仓储接口与数据访问契约。
 */

/**
 * EventStoreRepository 边界（§6.5）——是 eventstore-spec §9.2 EventStoreService 的 M1 子集（仅 append + list）。
 * EventStoreAppendInput 复用 EventDraft 形状：不含 stream_revision，由 append 在事务内用 advisory lock + MAX+1 分配。
 * append 与业务表更新必须在同一 PG 事务（§7.2 硬约束）。
 */
import type { ProjectId, TenantId } from "../context.ts";
import type { ActorType, EntityRef, EventStoreRecord } from "../domain/records.ts";

export interface EventStoreAppendInput {
  tenantId: TenantId;
  projectId: ProjectId;
  streamId?: string; // 缺省由 entityRef 派生，如 'chapter:<chapter_id>'
  kind: string;
  kindVersion?: number;
  actorType: ActorType;
  actorId?: string;
  entityRef: EntityRef;
  // payload 形状按 kind 各异，由 service 拼装。注：M1 append 暂**不**在仓层按 kind 做 zod 校验
  // （per-kind payload registry 留后续切片接入，见 eventstore-spec §6.3/§11）；当前字段正确性靠 service 与契约人工对齐。
  payload: unknown;
  causeEventId?: string;
  gitRef?: string;
  traceId?: string;
}

export interface EventStoreFilter {
  // 直接按 stream_id 查（覆盖 append 用过自定义 streamId 的流）；与 entityRef 二选一，streamId 优先。
  streamId?: string;
  entityRef?: EntityRef;
  kind?: string | readonly string[];
  actorId?: string;
  kindVersion?: number;
  taskId?: string;
  traceId?: string;
  limit: number;
}

/** 自动审核解析必须自己验证历史/受损行，故这里把宽数据库列保留为 unknown。 */
export interface AutoReviewEventRecord {
  readonly eventId: string;
  readonly tenantId: string;
  readonly projectId: string;
  readonly streamId: string;
  readonly streamRevision: number;
  readonly kind: string;
  readonly kindVersion: number;
  readonly actorType: string | null;
  readonly actorId: string | null;
  readonly entityRef: unknown;
  readonly payload: unknown;
  readonly causeEventId: string | null;
  readonly gitRef: string | null;
  readonly traceId: string | null;
  readonly createdAt: Date;
}

export interface EventStoreRepository {
  append(event: EventStoreAppendInput): Promise<EventStoreRecord>;
  list(filter: EventStoreFilter): Promise<readonly EventStoreRecord[]>;
  findAutoReviewEventById(eventId: string): Promise<AutoReviewEventRecord | null>;
  listAutoReviewSettlements(requestId: string): Promise<readonly AutoReviewEventRecord[]>;
  /** 在当前租户事务中复核终态，只有代次未变才移除扫描候选。 */
  reconcileAutoReviewSettlement(requestId: string, generation: string): Promise<boolean>;
}
