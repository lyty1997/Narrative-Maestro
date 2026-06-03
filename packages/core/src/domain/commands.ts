/**
 * Domain command（service 写入口的 domain 入参；wire DTO 由 apps/api 边界映射成这些）。
 * 对齐 `docs/backend/data/repository-and-transaction-contract.md §8`。
 *
 * chapters 已有 volume_id 列（migration 0001 补；volumes 表未建故可空无 FK），CreateChapterCommand 带 volumeId；
 * rule_id 是 wire 创建入参、非 chapters 列（rule↔chapter 经 rules.chapter_number 关联），不进 command。
 */
import type { GuidanceLevel, TemplateId } from "@narrative-maestro/shared";

import type { ChapterId, ProjectId, VolumeId } from "../context.ts";

export interface CreateProjectCommand {
  title: string;
  templateId: TemplateId;
  guidanceLevel: GuidanceLevel;
  autoAdvance: boolean;
  monthlyCostLimitMicrounits?: number;
}

export interface CreateChapterCommand {
  projectId: ProjectId;
  volumeId?: VolumeId | null;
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
