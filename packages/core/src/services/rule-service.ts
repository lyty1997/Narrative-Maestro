/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：实现规则应用服务流程及其业务不变量。
 */

/**
 * RuleService：M1 章节级细纲 / 写作约束纵切。
 *
 * create 走幂等 UoW，保证 rules 行、rules.created 与成功快照原子；PATCH 依 revision 乐观锁，
 * 与项目 PATCH 一样直接走 tenant transaction，不额外叠 Idempotency-Key。
 */
import {
  AuthorIntentListSchema,
  createUuidV7,
  HookDesignSchema,
  normalizeHookDesignForPatch
} from "@narrative-maestro/shared";

import type { CommandContext, ProjectId, RequestContext, TenantContext } from "../context.ts";
import type {
  IdempotentOutcome,
  TenantDb,
  WithIdempotentUnitOfWork,
  WithTenantTransaction
} from "../db/transaction.ts";
import type { CreateRuleCommand, PatchRuleCommand } from "../domain/commands.ts";
import type { RuleRecord } from "../domain/records.ts";
import { ConflictDomainError, DomainError } from "../errors.ts";
import type { RuleListQuery, RuleRecordPage, RuleRevisionPatch } from "../repositories/rule-repository.ts";
import { translateRepositoryConflict } from "./conflict-translation.ts";
import { selectChapterRule } from "./chapter-plan.ts";
import { jsonValuesEqual } from "./json-semantics.ts";
import { planCopy } from "./material-snapshot.ts";
import { computeRequestHash } from "./request-hash.ts";

// 两个入口都先锁目录，避免更新后追加事件时才经外键等待作品。目录锁固定关联，
// 侧栏再锁原章。规则只读不取共享锁，等关联大纲按序锁完后由带版本条件的 UPDATE 取得写锁。
async function ruleForPatch(tx: TenantDb, command: PatchRuleCommand): Promise<RuleRecord | null> {
  const current = await tx.rules.findRuleById(command.ruleId);
  if (!current || (await tx.materials.lockCatalog(current.projectId, "share")) === null) return null;
  if (command.chapterId === undefined) return tx.rules.findRuleById(command.ruleId);
  const chapter = await tx.chapters.lockChapterForDraftWrite(command.chapterId);
  if (chapter?.projectId !== current.projectId) return null;
  return selectChapterRule(tx, chapter, command.ruleId);
}

export interface RuleService {
  createRule(
    ctx: TenantContext,
    requestContext: RequestContext,
    command: CreateRuleCommand,
    opts: CommandContext
  ): Promise<IdempotentOutcome<RuleRecord>>;
  listRules(ctx: TenantContext, projectId: ProjectId, query: RuleListQuery): Promise<RuleRecordPage>;
  patchRule(
    ctx: TenantContext,
    requestContext: RequestContext,
    command: PatchRuleCommand
  ): Promise<RuleRecord>;
}

export interface RuleServiceDeps {
  readonly withTenantTransaction: WithTenantTransaction;
  readonly withIdempotentUnitOfWork: WithIdempotentUnitOfWork;
  readonly toRuleSnapshot: (rule: RuleRecord) => unknown;
}

function changedRulePatch(
  current: RuleRecord,
  command: PatchRuleCommand
): {
  readonly patch: Omit<RuleRevisionPatch, "ruleId" | "expectedRevision">;
  readonly fieldsChanged: readonly string[];
} {
  const patch: Omit<RuleRevisionPatch, "ruleId" | "expectedRevision"> = {};
  const fieldsChanged: string[] = [];

  if (command.detailedOutline !== undefined && command.detailedOutline !== current.detailedOutline) {
    patch.detailedOutline = command.detailedOutline;
    fieldsChanged.push("detailed_outline");
  }
  if (
    command.writingConstraints !== undefined &&
    !jsonValuesEqual(command.writingConstraints, current.writingConstraints)
  ) {
    patch.writingConstraints = command.writingConstraints;
    fieldsChanged.push("writing_constraints");
  }
  if (command.hookDesign !== undefined && !jsonValuesEqual(command.hookDesign, current.hookDesign)) {
    patch.hookDesign = command.hookDesign;
    fieldsChanged.push("hook_design");
  }
  return { patch, fieldsChanged };
}

function revisionConflict(
  deps: Readonly<RuleServiceDeps>,
  rule: RuleRecord,
  expectedRevision: number
): ConflictDomainError<"rule.revision_conflict"> {
  return new ConflictDomainError("rule.revision_conflict", deps.toRuleSnapshot(rule), {
    params: {
      rule_id: rule.id,
      expected_revision: expectedRevision,
      actual_revision: rule.revision
    }
  });
}

function withoutLegacyDroppedKey(
  value: Readonly<Record<string, unknown>>
): Readonly<Record<string, unknown>> {
  return Object.fromEntries(Object.entries(value).filter(([key]) => key !== "__proto__"));
}

function normalizeHookDesign(value: Readonly<Record<string, unknown>>): Readonly<Record<string, unknown>> {
  const parsed = HookDesignSchema.safeParse(value);
  if (!parsed.success)
    throw new DomainError("request.validation_failed", { params: { field: "hook_design" } });
  return parsed.data;
}

async function validateIntentOutlines(
  tx: TenantDb,
  projectId: ProjectId,
  tenantId: string,
  hookDesign: Readonly<Record<string, unknown>>,
  projectMissing: () => DomainError
): Promise<void> {
  const raw = hookDesign["author_intents"];
  if (raw === undefined) return;
  const intents = AuthorIntentListSchema.parse(raw);
  const ids = [
    ...new Set(
      intents.flatMap((intent) =>
        intent.related_outline_id === undefined ? [] : [intent.related_outline_id.toLowerCase()]
      )
    )
  ].sort();
  if (ids.length === 0) return;
  // 与 Outline 删除和改序一致，先锁项目，再按小写 UUID 升序锁节点，父子关系不保证 ID 大小。
  const project = await tx.projects.lockActiveProjectById(projectId, "share");
  if (project?.tenantId.toLowerCase() !== tenantId.toLowerCase()) throw projectMissing();
  for (const id of ids) {
    const node = await tx.outlines.lockActiveById(id);
    if (
      node?.projectId.toLowerCase() !== project.id.toLowerCase() ||
      node.tenantId.toLowerCase() !== tenantId.toLowerCase()
    ) {
      throw new DomainError("outline.not_found", { params: { outline_id: id } });
    }
  }
}

export function createRuleService(deps: Readonly<RuleServiceDeps>): RuleService {
  return {
    async createRule(ctx, requestContext, command, opts) {
      const ruleId = createUuidV7();
      // API 契约声明 volume_id 缺省与 null 等价；先规范化再 hash，避免同一业务请求重试误判冲突。
      const intent = {
        ...command,
        hookDesign: normalizeHookDesign(command.hookDesign),
        volumeId: command.volumeId ?? null
      };
      const requestHash = computeRequestHash(opts.operationType, intent);
      const rawIntent = { ...intent, hookDesign: command.hookDesign };
      const untrimmedHash = computeRequestHash(opts.operationType, rawIntent);
      // 旧版 z.record 只重建这两个顶层对象，嵌套自有键一直属于请求身份。
      const legacyHash =
        Object.hasOwn(intent.writingConstraints, "__proto__") || Object.hasOwn(intent.hookDesign, "__proto__")
          ? computeRequestHash(opts.operationType, {
              ...rawIntent,
              writingConstraints: withoutLegacyDroppedKey(rawIntent.writingConstraints),
              hookDesign: withoutLegacyDroppedKey(rawIntent.hookDesign)
            })
          : undefined;
      const requestedVolumeId = command.volumeId;
      return deps.withIdempotentUnitOfWork(
        ctx,
        {
          operationType: opts.operationType,
          idempotencyKey: opts.idempotencyKey,
          requestHash,
          ...(legacyHash === undefined ? {} : { legacyRuleSnapshotHash: legacyHash }),
          ...(untrimmedHash === requestHash ? {} : { legacyRuleIntentHash: untrimmedHash }),
          successStatus: 201,
          resourceType: "rule",
          resourceIdOf: (rule) => rule.id,
          toSnapshot: deps.toRuleSnapshot
        },
        async (tx) => {
          const project = await tx.projects.findProjectById(command.projectId);
          if (project?.deletedAt !== null) {
            throw new DomainError("project.not_found", {
              params: { project_id: command.projectId }
            });
          }

          await validateIntentOutlines(
            tx,
            project.id,
            ctx.tenantId,
            intent.hookDesign,
            () => new DomainError("project.not_found", { params: { project_id: command.projectId } })
          );

          const useDefaultVolume = requestedVolumeId === undefined || requestedVolumeId === null;
          const volume = useDefaultVolume
            ? await tx.volumes.findDefaultByProject(command.projectId)
            : await tx.volumes.findActiveById(requestedVolumeId);
          if (volume === null && useDefaultVolume) {
            throw new DomainError("system.unknown", {
              message: `项目 ${command.projectId} 缺少 active 默认卷，违反项目创建/迁移不变量`
            });
          }
          if (volume?.projectId !== command.projectId) {
            throw new DomainError("volume.not_found", {
              params: {
                project_id: command.projectId,
                volume_id: requestedVolumeId ?? null
              }
            });
          }

          let rule: RuleRecord;
          try {
            rule = await tx.rules.insertRule({
              id: ruleId,
              tenantId: ctx.tenantId,
              projectId: command.projectId,
              volumeId: volume.id,
              chapterNumber: command.chapterNumber,
              detailedOutline: command.detailedOutline,
              writingConstraints: command.writingConstraints,
              hookDesign: intent.hookDesign
            });
          } catch (err) {
            translateRepositoryConflict(err, "rule.chapter_conflict", "rule.chapter_conflict", {
              project_id: command.projectId,
              chapter_number: command.chapterNumber,
              volume_id: volume.id
            });
            throw err;
          }

          await tx.materials.recordEdit(ctx, null, planCopy(rule));
          await tx.eventStore.append({
            tenantId: ctx.tenantId,
            projectId: command.projectId,
            kind: "rules.created",
            actorType: "user",
            actorId: ctx.userId,
            entityRef: { kind: "rule", id: ruleId },
            payload: {
              rule_id: ruleId,
              project_id: command.projectId,
              volume_id: volume.id,
              chapter_number: command.chapterNumber,
              detailed_outline: command.detailedOutline,
              writing_constraints: command.writingConstraints,
              hook_design: intent.hookDesign,
              revision: rule.revision
            },
            traceId: requestContext.traceId
          });
          return rule;
        }
      );
    },

    listRules(ctx, projectId, query) {
      return deps.withTenantTransaction(ctx, async (tx) => {
        const project = await tx.projects.findProjectById(projectId);
        if (project?.deletedAt !== null) {
          throw new DomainError("project.not_found", { params: { project_id: projectId } });
        }
        return tx.rules.listRules(projectId, query);
      });
    },

    patchRule(ctx, requestContext, command) {
      return deps.withTenantTransaction(ctx, async (tx) => {
        const current = await ruleForPatch(tx, command);
        if (current === null) {
          throw new DomainError("rule.not_found", { params: { rule_id: command.ruleId } });
        }
        const [owningProject, owningVolume] = await Promise.all([
          tx.projects.findProjectById(current.projectId),
          tx.volumes.findActiveById(current.volumeId)
        ]);
        // rules_volume_owner_fk 已保证 Rule 与 Volume 同 tenant/project；这里显式检查的是两级父资源仍 active。
        if (owningProject === null) {
          throw new DomainError("rule.not_found", { params: { rule_id: command.ruleId } });
        }
        if (owningProject.deletedAt !== null || owningVolume === null) {
          throw new DomainError("rule.not_found", { params: { rule_id: command.ruleId } });
        }
        if (current.revision !== command.revision) {
          throw revisionConflict(deps, current, command.revision);
        }

        let hookDesign: Readonly<Record<string, unknown>> | undefined;
        if (command.hookDesign !== undefined) {
          try {
            hookDesign = normalizeHookDesignForPatch(current.hookDesign, command.hookDesign);
          } catch {
            throw new DomainError("request.validation_failed", { params: { field: "hook_design" } });
          }
        }
        if (hookDesign !== undefined) {
          await validateIntentOutlines(
            tx,
            current.projectId,
            ctx.tenantId,
            hookDesign,
            () => new DomainError("rule.not_found", { params: { rule_id: command.ruleId } })
          );
        }
        const { patch, fieldsChanged } = changedRulePatch(current, {
          ...command,
          ...(hookDesign === undefined ? {} : { hookDesign })
        });
        if (fieldsChanged.length === 0) {
          return current;
        }

        const updated = await tx.rules.updateRule({
          ruleId: command.ruleId,
          expectedRevision: command.revision,
          ...patch
        });
        if (updated === null) {
          const latest = await tx.rules.findRuleById(command.ruleId);
          if (latest === null) {
            throw new DomainError("rule.not_found", { params: { rule_id: command.ruleId } });
          }
          throw revisionConflict(deps, latest, command.revision);
        }

        // 先比较版本并锁定材料，再为旧行追加保全引用，和收尾替换保持同一锁序。失败时整笔回滚。
        if (patch.detailedOutline === "" && current.detailedOutline !== "") {
          await tx.materials.retain({
            ...ctx,
            ...planCopy(current),
            operation: "before_replace",
            name: null,
            traceId: requestContext.traceId
          });
        }
        await tx.materials.recordEdit(ctx, planCopy(current), planCopy(updated));
        await tx.eventStore.append({
          tenantId: ctx.tenantId,
          projectId: updated.projectId,
          kind: "rules.updated",
          actorType: "user",
          actorId: ctx.userId,
          entityRef: { kind: "rule", id: updated.id },
          payload: {
            rule_id: updated.id,
            before_revision: current.revision,
            after_revision: updated.revision,
            fields_changed: fieldsChanged
          },
          traceId: requestContext.traceId
        });
        return updated;
      });
    }
  };
}
