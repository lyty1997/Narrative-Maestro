/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：提供本章安排关联、留稿和建议采纳，按材料和原版本复核。
 */

import { createDraftAdoptions, type AdoptionDeps, type AdoptionMethods } from "./draft-adoption.ts";
export type { AdoptionReceipt, AdoptDraftCommand } from "./draft-adoption.ts";
import { createMaterialHistory, type MaterialHistoryMethods } from "./material-history.ts";
export type { MaterialDetail, KeepMaterialCommand } from "./material-history.ts";
import { createUuidV7 } from "@narrative-maestro/shared";
import type {
  ChapterId,
  CommandContext,
  Page,
  PageQuery,
  RequestContext,
  TenantContext
} from "../context.ts";
import type { IdempotentOutcome, TenantDb } from "../db/transaction.ts";
import type { RuleRecord } from "../domain/records.ts";
import { ConflictDomainError, DomainError } from "../errors.ts";
import type { PlanDetail, PlanTarget, PlanVersion } from "../repositories/material-repository.ts";
import { chapterRevisionConflict } from "./chapter-conflict.ts";
import { computeRequestHash } from "./request-hash.ts";
export type { PlanDetail, PlanVersion, PlanTarget } from "../repositories/material-repository.ts";

export interface ConfirmPlanCommand extends PlanTarget {
  readonly chapterId: ChapterId;
  readonly revision: number;
  readonly chapterRevision: number;
}
interface MaterialServiceDeps extends AdoptionDeps {
  readonly toPlanSnapshot: (item: PlanVersion) => unknown;
}
export interface MaterialService extends MaterialHistoryMethods, AdoptionMethods {
  confirmPlan(
    ctx: TenantContext,
    request: RequestContext,
    command: ConfirmPlanCommand,
    opts: CommandContext
  ): Promise<IdempotentOutcome<PlanVersion>>;
  listPlans(ctx: TenantContext, target: PlanTarget, page: PageQuery): Promise<Page<PlanVersion>>;
  getPlan(ctx: TenantContext, target: PlanTarget, versionId: string): Promise<PlanDetail>;
}

async function lockProject(tx: TenantDb, projectId: string, mode: "share" | "update"): Promise<number> {
  const revision = await tx.materials.lockCatalog(projectId, mode);
  if (revision === null) throw new DomainError("project.not_found", { params: { project_id: projectId } });
  return revision;
}
async function lockPlan(tx: TenantDb, target: PlanTarget): Promise<RuleRecord> {
  const rule = await tx.rules.lockRuleForReviewBasis(target.ruleId);
  if (rule?.projectId !== target.projectId)
    throw new DomainError("rule.not_found", { params: { rule_id: target.ruleId } });
  return rule;
}
async function binding(tx: TenantDb, command: ConfirmPlanCommand, write: boolean) {
  const catalogRevision = await lockProject(tx, command.projectId, write ? "update" : "share");
  const chapter = await tx.chapters.lockChapterForDraftWrite(command.chapterId);
  if (chapter?.projectId !== command.projectId)
    throw new DomainError("chapter.not_found", { params: { chapter_id: command.chapterId } });
  const rule = await lockPlan(tx, command);
  return { catalogRevision, chapter, rule };
}
export function createMaterialService(deps: Readonly<MaterialServiceDeps>): MaterialService {
  return {
    ...createMaterialHistory(deps),
    ...createDraftAdoptions(deps),
    async confirmPlan(ctx, request, command, opts) {
      if (opts.operationType !== "material.confirm") throw new DomainError("request.invalid_idempotency_key");
      const outcome = await deps.withIdempotentUnitOfWork<PlanVersion>(
        ctx,
        {
          ...opts,
          requestHash: computeRequestHash(opts.operationType, command),
          successStatus: 201,
          resourceType: "material_version",
          resourceIdOf: (item) => item.id,
          toSnapshot: deps.toPlanSnapshot
        },
        async (tx) => {
          const { catalogRevision, chapter, rule } = await binding(tx, command, true);
          if (chapter.revision !== command.chapterRevision)
            throw await chapterRevisionConflict(
              deps.toChapterConflictCurrent,
              ctx,
              tx,
              chapter,
              command.chapterRevision
            );
          if (rule.revision !== command.revision)
            throw new ConflictDomainError("rule.revision_conflict", deps.toRuleConflictCurrent(rule), {
              params: {
                rule_id: rule.id,
                expected_revision: command.revision,
                actual_revision: rule.revision
              }
            });
          const { volumeId, chapterNumber, detailedOutline, writingConstraints, hookDesign } = rule;
          const item = await tx.materials.insertLink({
            ...command,
            id: createUuidV7(),
            operation: "link",
            tenantId: ctx.tenantId,
            userId: ctx.userId,
            traceId: request.traceId,
            catalogRevision,
            original: { volumeId, chapterNumber, detailedOutline, writingConstraints, hookDesign }
          });
          if (!item)
            throw new DomainError("rule.chapter_conflict", {
              params: { project_id: rule.projectId, chapter_number: chapterNumber }
            });
          return item;
        }
      );
      // 重放仍核对可见性。已留原件的版本不会因随后的改写而漂移。
      if (outcome.replayed) await deps.withTenantTransaction(ctx, (tx) => binding(tx, command, false));
      return outcome;
    },
    listPlans(ctx, target, page) {
      return deps.withTenantTransaction(ctx, async (tx) => {
        await lockProject(tx, target.projectId, "share");
        await lockPlan(tx, target);
        return tx.materials.listPlans(target, page);
      });
    },
    getPlan(ctx, target, versionId) {
      return deps.withTenantTransaction(ctx, async (tx) => {
        await lockProject(tx, target.projectId, "share");
        await lockPlan(tx, target);
        const detail = await tx.materials.getPlan(target, versionId);
        if (!detail) throw new DomainError("rule.not_found", { params: { rule_id: target.ruleId } });
        return detail;
      });
    }
  };
}
