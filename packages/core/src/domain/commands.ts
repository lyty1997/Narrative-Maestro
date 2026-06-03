/**
 * Domain command（service 写入口的 domain 入参；wire DTO 由 apps/api 边界映射成这些）。
 * 对齐 `docs/backend/data/repository-and-transaction-contract.md §8`。
 *
 * 注意 M1 migration 缺口：chapters 表（migration 0001）无 volume_id / rule_id 列，volumes/outlines/rules
 * 表也尚未建。故 CreateChapterCommand 只含可持久字段；wire 的 volume_id / rule_id 在 M1 由边界忽略，
 * 待 A.05 补列后启用（已记入下游待办）。
 */
import type { GuidanceLevel, TemplateId } from "@narrative-maestro/shared";

import type { ChapterId, ProjectId } from "../context.ts";

export interface CreateProjectCommand {
  title: string;
  templateId: TemplateId;
  guidanceLevel: GuidanceLevel;
  autoAdvance: boolean;
  monthlyCostLimitMicrounits?: number;
}

export interface CreateChapterCommand {
  projectId: ProjectId;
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
