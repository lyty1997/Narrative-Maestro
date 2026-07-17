/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：定义卷仓储接口与数据访问契约。
 */

/**
 * VolumeRepository 边界（§6.3a）。M1 不开放卷管理 API，但 Project/Chapter/Rule service 都依赖这条数据边界：
 * 项目创建真实默认卷；创建 Chapter/Rule 时把缺省 volume_id 解析成 active volume_number=1。
 */
import type { ProjectId, TenantId, VolumeId } from "../context.ts";
import type { VolumeRecord } from "../domain/records.ts";

export interface VolumeInsert {
  id: VolumeId;
  tenantId: TenantId;
  projectId: ProjectId;
  volumeNumber: number;
  title: string;
  goal: string;
  conflict: string;
  climax: string;
  hook: string;
  chapterRange: string;
  relatedPlotlines: readonly string[];
  metadata: Readonly<Record<string, unknown>>;
}

export interface VolumeRepository {
  // 两个 find 都只返回未软删记录；tenant 可见性由事务 RLS 强制。
  findActiveById(volumeId: VolumeId): Promise<VolumeRecord | null>;
  findDefaultByProject(projectId: ProjectId): Promise<VolumeRecord | null>;
  insertVolume(input: VolumeInsert): Promise<VolumeRecord>;
}
