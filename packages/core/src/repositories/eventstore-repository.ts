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
  payload: unknown; // 写入前 zod 校验（按 kind）
  causeEventId?: string;
  gitRef?: string;
  traceId?: string;
}

export interface EventStoreFilter {
  entityRef?: EntityRef;
  kind?: string | readonly string[];
  actorId?: string;
  traceId?: string;
  limit: number;
}

export interface EventStoreRepository {
  append(event: EventStoreAppendInput): Promise<EventStoreRecord>;
  list(filter: EventStoreFilter): Promise<readonly EventStoreRecord[]>;
}
