/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：在当前租户内登记主会话委托，按原章关联和有效目录顺序取材。
 */

import { and, eq, desc, isNull, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import type { DbTransaction } from "../../db/transaction.ts";
import { directorWritings as tasks, materialVersions as links, chapters, volumes } from "../../db/schema.ts";
import type { WritingRequest, WritingRepository } from "../writing-repository.ts";

export class PgWritingRepository implements WritingRepository {
  constructor(private readonly tx: DbTransaction) {}
  async enqueue(request: WritingRequest): Promise<void> {
    // Drizzle 的默认 INSERT 会把状态和执行权也列在字段清单中。新请求只获这十二列的 INSERT 权限。
    const r = request;
    await this.tx.execute(sql`insert into ${tasks}
     (id,tenant_id,user_id,project_id,chapter_id,conversation_id,reply_id,writer_task_id,trace_id,action,plan,basis)
     values (${r.id},${r.tenantId},${r.userId},${r.projectId},${r.chapterId},${r.conversationId},${r.replyId},
     ${r.writerTaskId},${r.traceId},${r.action},${JSON.stringify(r.plan)}::jsonb,${JSON.stringify(r.basis)}::jsonb)`);
  }
  async matchesReply(projectId: string, replyId: string, writingId: string) {
    const [task] = await this.tx
      .select({ id: tasks.id })
      .from(tasks)
      .where(and(eq(tasks.projectId, projectId), eq(tasks.replyId, replyId), eq(tasks.id, writingId)));
    return task !== undefined;
  }
  async linkedPlan(projectId: string, chapterId: string) {
    const [link] = await this.tx
      .select({ linkId: links.id, id: links.ruleId })
      .from(links)
      .where(
        and(eq(links.projectId, projectId), eq(links.chapterId, chapterId), eq(links.operation, "link"))
      );
    return link ?? null;
  }
  async preceding(projectId: string, chapterId: string, mode: "share" | "snapshot") {
    const target = alias(chapters, "target"),
      vol = alias(volumes, "target_volume");
    const query = this.tx
      .select({ id: chapters.id })
      .from(chapters)
      .innerJoin(volumes, and(eq(volumes.id, chapters.volumeId), isNull(volumes.deletedAt)))
      .innerJoin(
        target,
        and(eq(target.id, chapterId), eq(target.projectId, chapters.projectId), isNull(target.deletedAt))
      )
      .innerJoin(vol, and(eq(vol.id, target.volumeId), isNull(vol.deletedAt)))
      .where(
        and(
          eq(chapters.projectId, projectId),
          isNull(chapters.deletedAt),
          eq(chapters.inStory, true),
          eq(chapters.inMainOrder, true),
          sql`(${volumes.volumeNumber},${chapters.catalogPosition},${chapters.id}) < (${vol.volumeNumber},${target.catalogPosition},${target.id})`
        )
      )
      .orderBy(desc(volumes.volumeNumber), desc(chapters.catalogPosition), desc(chapters.id))
      .limit(3);
    const rows = await (mode === "share" ? query.for("share", { of: chapters }) : query);
    return rows.map((r) => r.id).reverse();
  }
}
