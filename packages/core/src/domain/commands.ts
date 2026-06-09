/**
 * Domain command（service 写入口的 domain 入参；wire DTO 由 apps/api 边界映射成这些）。
 * 对齐 `docs/backend/data/repository-and-transaction-contract.md §8`。
 *
 * chapters 已有 volume_id 列（migration 0001 补；volumes 表未建故可空无 FK），CreateChapterCommand 带 volumeId；
 * ruleId 是 service 入参（校验规则存在/属租户，对应 rule.not_found），故进 command，但不存入 chapters 行
 * （rule↔chapter 经 rules.chapter_number 关联，非 chapters 列）。
 */
import type { GuidanceLevel, TemplateId } from "@narrative-maestro/shared";

import type { ChapterId, ProjectId, RuleId, VolumeId } from "../context.ts";

export interface CreateProjectCommand {
  title: string;
  templateId: TemplateId;
  guidanceLevel: GuidanceLevel;
  autoAdvance: boolean;
  monthlyCostLimitMicrounits?: number;
}

// PATCH /projects/{id}：字段级更新，全部可选；只带的字段才更新（语义对齐 m1-api-contract §7.2）。
// 与 ProjectRepository.ProjectMetadataPatch 当前同形（service 直接透传），但分层独立——
// command 是 service 入参契约，repo patch 是仓入参，二者将来可独立演进。
export interface PatchProjectCommand {
  title?: string;
  guidanceLevel?: GuidanceLevel;
  autoAdvance?: boolean;
  monthlyCostLimitMicrounits?: number;
  modelPreferences?: Readonly<Record<string, unknown>>;
  styleConfig?: Readonly<Record<string, unknown>>;
}

export interface CreateChapterCommand {
  projectId: ProjectId;
  volumeId?: VolumeId | null;
  // ruleId：创建时关联的写作规则。service 校验其存在且属当前 tenant，否则 chapter rule.not_found（m1-api-contract §8.4）。
  // 不存入 chapters 行（rule↔chapter 经 rules.chapter_number 关联），但作为 service 入参必须进 command。
  ruleId?: RuleId | null;
  chapterNumber: number;
  title: string;
}

export interface PublishChapterCommand {
  chapterId: ChapterId;
  chapterRevision: number;
  draftRevision: number;
  baseGitRef: string | null;
  commitMessage: string;
  submitForReview: boolean;
}
