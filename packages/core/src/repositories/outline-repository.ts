/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：定义项目活动大纲节点的租户事务内读取边界。
 */

import type { ProjectId } from "../context.ts";
import type { OutlineRecord } from "../domain/records.ts";

export interface OutlineRepository {
  listActiveByProject(projectId: ProjectId): Promise<readonly OutlineRecord[]>;
}
