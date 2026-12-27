/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：定义作者的材料原件、历史和稳定章计划关联读取。
 */

import type { MaterialHistoryRepository } from "./material-history.ts";
import type { ChapterId, Page, PageQuery, ProjectId, RuleId, TenantContext } from "../context.ts";
import type { RuleRecord } from "../domain/records.ts";

export interface PlanTarget {
  readonly projectId: ProjectId;
  readonly ruleId: RuleId;
}
export type PlanOriginal = Readonly<
  Pick<RuleRecord, "volumeId" | "chapterNumber" | "detailedOutline" | "writingConstraints" | "hookDesign">
>;
export interface PlanVersion extends PlanTarget {
  readonly id: string;
  readonly operation: "link";
  readonly chapterId: ChapterId;
  readonly revision: number;
  readonly chapterRevision: number;
  readonly catalogRevision: number;
  readonly createdAt: Date;
}
export interface PlanDetail extends PlanVersion {
  readonly original: PlanOriginal;
}
export type LinkPlanInput = Omit<PlanDetail, "createdAt"> &
  Pick<TenantContext, "tenantId" | "userId"> & { readonly traceId: string };
export type AdoptionSource =
  | { readonly writingId: string; readonly cliContributionId?: never }
  | { readonly cliContributionId: string; readonly writingId?: never };
export type AdoptionInput = AdoptionSource &
  Pick<TenantContext, "tenantId" | "userId"> & {
    readonly id: string;
    readonly projectId: ProjectId;
    readonly chapterId: ChapterId;
    readonly beforeVersionId: string;
    readonly chapterRevision: number;
    readonly draftRevision: number;
    readonly resultRevision: number;
  };
export type LastDraftAdoption = AdoptionSource &
  Pick<AdoptionInput, "id" | "beforeVersionId" | "chapterRevision" | "resultRevision">;
export interface MaterialRepository extends MaterialHistoryRepository {
  lockAdoptionOwner(): Promise<boolean>;
  latestAdoption(projectId: ProjectId, chapterId: ChapterId): Promise<LastDraftAdoption | null>;
  recordAdoption(input: AdoptionInput): Promise<void>;
  // 先锁有权操作的作品，获取关联时的目录基线。读和回放只持共享锁。
  lockCatalog(projectId: ProjectId, mode: "update" | "share"): Promise<number | null>;
  insertLink(input: LinkPlanInput): Promise<PlanVersion | null>;
  // 同时检查计划和原章两端，防止另一份同号安排冒用已有归属。
  links(projectId: ProjectId, ruleId: RuleId, chapterId?: ChapterId): Promise<readonly PlanVersion[]>;
  listPlans(target: PlanTarget, page: PageQuery): Promise<Page<PlanVersion>>;
  getPlan(target: PlanTarget, versionId: string): Promise<PlanDetail | null>;
}
