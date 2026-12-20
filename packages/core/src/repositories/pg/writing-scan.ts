/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：为定期恢复任务提供只读的待处理标识，限制维护查询时长。
 */

import type { DbClient } from "../../db/client.ts";
import type { WritingJob } from "../writing-attempts.ts";
import type { WritingScan } from "../../services/writing-coordinator.ts";

/** 维护扫描只取恢复身份，既不暴露系统事务，也不在系统池读取或改写写作业务行。 */
export function createWritingScan(client: Pick<DbClient, "system">): WritingScan {
  const pool = client.system;
  return (cursor, limit) =>
    pool.begin("read only", async (tx) => {
      await tx`set local statement_timeout = '2s'`;
      return tx<
        WritingJob[]
      >`select tenant_id as "tenantId",user_id as "userId",writer_task_id as "writerTaskId"
     from public.pending_writing_jobs
     where (${cursor}::uuid is null or writer_task_id>${cursor}::uuid)
     order by writer_task_id limit ${limit}`;
    });
}
