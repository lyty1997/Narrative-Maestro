/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：隔离手写与整章直写，在章节锁内核实起稿资格及暂停依据。
 */

import { permitsWorkingDraft, UuidSchema } from "@narrative-maestro/shared";
import { z } from "zod";
import type { TenantDb } from "../db/transaction.ts";
import type { ChapterRecord, EventStoreRecord } from "../domain/records.ts";
import type { TenantContext } from "../context.ts";

const transition = z.object({
  task_id: UuidSchema,
  to_status: z.literal("DRAFTING"),
  before_revision: z.number().int().positive(),
  after_revision: z.number().int().positive(),
  base_git_ref: z.string().nullable()
});
const start = transition.extend({ to_draft_substate: z.literal("streaming") });
const pause = transition.extend({
  from_status: z.literal("DRAFTING"),
  from_draft_substate: z.literal("streaming"),
  to_draft_substate: z.literal("paused"),
  reason: z.string().min(1)
});
const failed = z.object({
  completion_status: z.enum(["failed", "cancelled"]),
  error_code: z.string().min(1)
});

// Writer 先持久化 output_prepared 才能外写 Git。只接受同章同任务的完整起止记录。
// 已准备的输出即使后来记了失败，也可能已写入文件，需要先由原任务核对。
async function verifiedPause(tx: TenantDb, ctx: TenantContext, row: ChapterRecord): Promise<boolean> {
  const entityRef = { kind: "chapter", id: row.id } as const;
  const matches = (e: EventStoreRecord) =>
    e.projectId === row.projectId &&
    e.tenantId === ctx.tenantId &&
    e.actorId === ctx.userId &&
    e.actorType === "writer" &&
    e.entityRef.kind === "chapter" &&
    e.entityRef.id === row.id;
  const [end, begin] = await tx.eventStore.list({ entityRef, kind: "chapter.status_changed", limit: 2 });
  if (
    !end ||
    !begin ||
    !matches(end) ||
    !matches(begin) ||
    end.streamId !== begin.streamId ||
    end.streamRevision <= begin.streamRevision
  )
    return false;
  const p = pause.safeParse(end.payload),
    s = start.safeParse(begin.payload);
  if (
    !p.success ||
    !s.success ||
    p.data.task_id !== s.data.task_id ||
    p.data.after_revision !== row.revision ||
    p.data.before_revision !== row.revision - 1 ||
    s.data.after_revision !== p.data.before_revision ||
    s.data.before_revision !== row.revision - 2 ||
    s.data.base_git_ref !== row.gitRef ||
    p.data.base_git_ref !== row.gitRef
  )
    return false;
  const events = await tx.eventStore.list({
    entityRef,
    taskId: p.data.task_id,
    kind: ["agent.task_failed", "agent.task_completed", "writer.output_prepared"],
    limit: 2
  });
  const terminal = events[0];
  if (
    events.length !== 1 ||
    terminal?.kind !== "agent.task_failed" ||
    !matches(terminal) ||
    terminal.streamId !== end.streamId ||
    terminal.streamRevision <= end.streamRevision
  )
    return false;
  const result = failed.safeParse(terminal.payload);
  return (
    result.success &&
    (result.data.completion_status === "cancelled"
      ? p.data.reason === "cancelled"
      : p.data.reason === result.data.error_code)
  );
}

// 工作台读取只在同一只读快照中判断。写入方必须在章锁内重新判断，不接受客户端的读取结论。
export async function canWriteLockedDraft(
  tx: TenantDb,
  ctx: TenantContext,
  row: ChapterRecord
): Promise<boolean> {
  if (!permitsWorkingDraft(row.status, row.draftSubstate, row.gitRef)) return false;
  if (row.status === "DRAFTING") return verifiedPause(tx, ctx, row);
  if (row.status === "BACKLOG")
    return (
      row.currentVersionId === null &&
      (await tx.chapterVersions.listVersions(row.id, { limit: 1 })).items.length === 0
    );
  return true;
}
