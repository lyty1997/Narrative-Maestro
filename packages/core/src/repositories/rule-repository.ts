/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：定义规则仓储接口与数据访问契约。
 */

/**
 * RuleRepository 边界（§6.3a）。列表按 (chapter_number ASC, id ASC) keyset；写入冲突和 revision CAS
 * 在 Repository 收敛成稳定结果，业务归属/四元组断言由 service 负责。
 */
import type { Page, ProjectId, RuleId, TenantId, VolumeId } from "../context.ts";
import type { RuleRecord } from "../domain/records.ts";

export type RuleRecordPage = Page<RuleRecord>;

export interface RuleListQuery {
  cursor?: string;
  limit: number;
  chapterNumber?: number;
  volumeId?: VolumeId;
}

export interface RuleInsert {
  id: RuleId;
  tenantId: TenantId;
  projectId: ProjectId;
  volumeId: VolumeId;
  chapterNumber: number;
  detailedOutline: string;
  writingConstraints: Readonly<Record<string, unknown>>;
  hookDesign: Readonly<Record<string, unknown>>;
}

export interface RuleRevisionPatch {
  ruleId: RuleId;
  expectedRevision: number;
  detailedOutline?: string;
  writingConstraints?: Readonly<Record<string, unknown>>;
  hookDesign?: Readonly<Record<string, unknown>>;
}

export interface RuleRepository {
  // 所有读取均要求安排与其所属卷同时可见，包括历史查回、外部授权和显式选择。
  listRules(projectId: ProjectId, input: RuleListQuery): Promise<RuleRecordPage>;
  findRuleById(ruleId: RuleId): Promise<RuleRecord | null>;
  // 复验后持有安排和卷的共享行锁至事务结束，避免 PATCH 或撤卷越过快照提交边界。
  lockRuleForReviewBasis(ruleId: RuleId): Promise<RuleRecord | null>;
  insertRule(input: RuleInsert): Promise<RuleRecord>;
  // revision 不匹配、记录不可见/已软删、或传入字段与当前值无实际差异时均不更新并返回 null。
  updateRule(input: RuleRevisionPatch): Promise<RuleRecord | null>;
}
