/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：实现项目应用服务流程及其业务不变量。
 */

/**
 * ProjectService facade（§8.1 / §8.5）的工厂实现。
 *
 * 分层：入参/出参均为 domain（ProjectRecord / *Command）；wire↔domain 映射在 apps/api 边界（F6/F7），故本文件不 import wire DTO。
 * 幂等 + Unit of Work 由 withIdempotentUnitOfWork 承担（§7.2），create 不手动 begin/mark；PATCH/DELETE 无 Idempotency-Key（§8.5），直接走 withTenantTransaction。
 *
 * 关键约束：所有库访问都在事务回调里完成（RLS 上下文已由 withTenantTransaction 注入）；
 * 外层方法刻意非 async、直接 return 事务 helper 的 promise——业务逻辑在回调内，避免「async 却无 await」。
 */
import { z } from "zod";

import { createUuidV7, UuidSchema } from "@narrative-maestro/shared";

import type { CommandContext, Page, ProjectId, RequestContext, TenantContext } from "../context.ts";
import type {
  IdempotencyCommittedResultRecovery,
  IdempotentOutcome,
  IdempotentUowFn,
  TenantDb,
  WithIdempotentUnitOfWork,
  WithTenantTransaction
} from "../db/transaction.ts";
import type { CreateProjectCommand, PatchProjectCommand } from "../domain/commands.ts";
import type { ConversationRecord, EventStoreRecord, ProjectRecord, VolumeRecord } from "../domain/records.ts";
import { DomainError, IdempotencyCommittedResultMismatchError } from "../errors.ts";
import type { ProjectListQuery } from "../repositories/project-repository.ts";
import { translateRepositoryConflict } from "./conflict-translation.ts";
import type { GitRepoProvisioner } from "./git-repo-provisioner.ts";
import { jsonValuesEqual } from "./json-semantics.ts";
import { computeRequestHash } from "./request-hash.ts";

// M1 项目月度成本默认上限：¥30 = 30_000_000 microunits（cross-cutting/quota-billing）；wire 省略该字段时用此默认。
const DEFAULT_MONTHLY_COST_LIMIT_MICROUNITS = 30_000_000;
const DEFAULT_VOLUME_NUMBER = 1;
const DEFAULT_VOLUME_TITLE = "第一卷";
const DEFAULT_VOLUME_CHAPTER_RANGE = "[1,100001)";

// #73：project.create 的跨存储恢复身份。严格 shape + v1；git_repo_path 不重复持久化，只从 project_id 推导。
const ProjectCreateOperationContextV1Schema = z
  .object({
    v: z.literal(1),
    project_id: UuidSchema,
    default_volume_id: UuidSchema
  })
  .strict();
type ProjectCreateOperationContextV1 = z.infer<typeof ProjectCreateOperationContextV1Schema>;

function throwProjectRecoveryMismatch(
  operationContext: ProjectCreateOperationContextV1,
  reason: string
): never {
  throw new IdempotencyCommittedResultMismatchError("project.create", operationContext.project_id, reason);
}

// CurrencyCode 在 M1 静态上只有 CNY；恢复仍显式检查运行时数据库值，避免未来扩枚举后静默放宽历史证明。
function isInitialProjectCurrency(currency: string): boolean {
  return currency === "CNY";
}

function isOriginalProject(
  project: ProjectRecord,
  ctx: TenantContext,
  command: Readonly<CreateProjectCommand>,
  operationContext: ProjectCreateOperationContextV1
): boolean {
  return (
    project.id === operationContext.project_id &&
    project.tenantId === ctx.tenantId &&
    project.title === command.title &&
    project.templateId === command.templateId &&
    project.status === "INSPIRATION" &&
    project.guidanceLevel === command.guidanceLevel &&
    project.autoAdvance === command.autoAdvance &&
    project.monthlyCostLimitMicrounits ===
      (command.monthlyCostLimitMicrounits ?? DEFAULT_MONTHLY_COST_LIMIT_MICROUNITS) &&
    isInitialProjectCurrency(project.currency) &&
    project.gitRepoPath === `repos/${operationContext.project_id}` &&
    project.deletedAt === null &&
    project.createdAt.getTime() === project.updatedAt.getTime() &&
    jsonValuesEqual(project.modelPreferences, {}) &&
    jsonValuesEqual(project.styleConfig, {})
  );
}

function isOriginalDefaultVolume(
  volume: VolumeRecord,
  project: ProjectRecord,
  ctx: TenantContext,
  operationContext: ProjectCreateOperationContextV1
): boolean {
  return (
    volume.id === operationContext.default_volume_id &&
    volume.tenantId === ctx.tenantId &&
    volume.projectId === project.id &&
    volume.volumeNumber === DEFAULT_VOLUME_NUMBER &&
    volume.title === DEFAULT_VOLUME_TITLE &&
    volume.goal === "" &&
    volume.conflict === "" &&
    volume.climax === "" &&
    volume.hook === "" &&
    volume.chapterRange === DEFAULT_VOLUME_CHAPTER_RANGE &&
    volume.deletedAt === null &&
    volume.createdAt.getTime() === volume.updatedAt.getTime() &&
    volume.createdAt.getTime() === project.createdAt.getTime() &&
    jsonValuesEqual(volume.relatedPlotlines, []) &&
    jsonValuesEqual(volume.metadata, {})
  );
}

function isCreationMainConversation(
  conversation: ConversationRecord,
  project: ProjectRecord,
  ctx: TenantContext
): boolean {
  return (
    conversation.tenantId === ctx.tenantId &&
    conversation.projectId === project.id &&
    conversation.deletedAt === null &&
    conversation.createdAt.getTime() === project.createdAt.getTime()
  );
}

function hasCreationEventIdentity(
  event: EventStoreRecord,
  expected: Readonly<{
    tenantId: string;
    projectId: string;
    streamId: string;
    kind: "project.created" | "volume.created" | "conversation.created";
    kindVersion: number;
    actorId: string;
    entityKind: "project" | "volume" | "conversation";
    entityId: string;
    payload: unknown;
    createdAt: Date;
  }>
): boolean {
  return (
    event.tenantId === expected.tenantId &&
    event.projectId === expected.projectId &&
    event.streamId === expected.streamId &&
    event.streamRevision === 1 &&
    event.kind === expected.kind &&
    event.kindVersion === expected.kindVersion &&
    event.actorType === "user" &&
    event.actorId === expected.actorId &&
    event.entityRef.kind === expected.entityKind &&
    event.entityRef.id === expected.entityId &&
    event.causeEventId === null &&
    event.gitRef === null &&
    event.traceId !== null &&
    event.createdAt.getTime() === expected.createdAt.getTime() &&
    jsonValuesEqual(event.payload, expected.payload)
  );
}

async function recoverCommittedProjectCreate(
  tx: TenantDb,
  ctx: TenantContext,
  command: Readonly<CreateProjectCommand>,
  operationContext: ProjectCreateOperationContextV1
): Promise<IdempotencyCommittedResultRecovery<ProjectRecord>> {
  const project = await tx.projects.findProjectById(operationContext.project_id);
  if (project === null) return { kind: "not_found" };
  if (!isOriginalProject(project, ctx, command, operationContext)) {
    throwProjectRecoveryMismatch(operationContext, "project_fields");
  }

  const volume = await tx.volumes.findActiveById(operationContext.default_volume_id);
  if (volume === null || !isOriginalDefaultVolume(volume, project, ctx, operationContext)) {
    throwProjectRecoveryMismatch(operationContext, "default_volume_fields");
  }

  const conversation = await tx.conversations.findMainByProject(project.id);
  if (conversation === null || !isCreationMainConversation(conversation, project, ctx)) {
    throwProjectRecoveryMismatch(operationContext, "main_conversation_fields");
  }

  const projectEvents = await tx.eventStore.list({
    entityRef: { kind: "project", id: project.id },
    kind: "project.created",
    limit: 2
  });
  const volumeEvents = await tx.eventStore.list({
    entityRef: { kind: "volume", id: volume.id },
    kind: "volume.created",
    limit: 2
  });
  const conversationEvents = await tx.eventStore.list({
    entityRef: { kind: "conversation", id: conversation.id },
    kind: "conversation.created",
    limit: 2
  });
  if (projectEvents.length !== 1) {
    throwProjectRecoveryMismatch(operationContext, "creation_event_count");
  }
  const projectEvent = projectEvents[0];
  if (projectEvent === undefined) {
    throwProjectRecoveryMismatch(operationContext, "creation_event_missing");
  }

  const baseProjectEventIdentity = {
    tenantId: ctx.tenantId,
    projectId: project.id,
    streamId: `project:${project.id}`,
    kind: "project.created" as const,
    actorId: ctx.userId,
    entityKind: "project" as const,
    entityId: project.id,
    createdAt: project.createdAt
  };
  const projectEventMatches =
    (projectEvent.kindVersion === 1 &&
      hasCreationEventIdentity(projectEvent, {
        ...baseProjectEventIdentity,
        kindVersion: 1,
        payload: {
          title: command.title,
          template_id: command.templateId
        }
      })) ||
    (projectEvent.kindVersion === 2 &&
      hasCreationEventIdentity(projectEvent, {
        ...baseProjectEventIdentity,
        kindVersion: 2,
        payload: {
          project_id: project.id,
          title: command.title,
          template_id: command.templateId,
          git_repo_path: project.gitRepoPath,
          default_volume_id: volume.id
        }
      })) ||
    (projectEvent.kindVersion === 3 &&
      hasCreationEventIdentity(projectEvent, {
        ...baseProjectEventIdentity,
        kindVersion: 3,
        payload: {
          project_id: project.id,
          title: command.title,
          template_id: command.templateId,
          git_repo_path: project.gitRepoPath,
          default_volume_id: volume.id,
          main_conversation_id: conversation.id
        }
      }));
  if (!projectEventMatches) {
    throwProjectRecoveryMismatch(operationContext, "project_created_event");
  }

  if (projectEvent.kindVersion === 1) {
    // v1 项目的默认卷和主会话都由后续 migration 回填；不得要求或伪造创建事件。
    if (volumeEvents.length !== 0 || conversationEvents.length !== 0) {
      throwProjectRecoveryMismatch(operationContext, "legacy_creation_events");
    }
    return { kind: "recovered", result: project };
  }

  const volumeEvent = volumeEvents[0];
  if (volumeEvents.length !== 1 || volumeEvent === undefined) {
    throwProjectRecoveryMismatch(operationContext, "volume_created_event_count");
  }
  if (
    !hasCreationEventIdentity(volumeEvent, {
      tenantId: ctx.tenantId,
      projectId: project.id,
      streamId: `volume:${volume.id}`,
      kind: "volume.created",
      kindVersion: 1,
      actorId: ctx.userId,
      entityKind: "volume",
      entityId: volume.id,
      payload: {
        volume_id: volume.id,
        volume_number: DEFAULT_VOLUME_NUMBER,
        title: DEFAULT_VOLUME_TITLE,
        chapter_range: DEFAULT_VOLUME_CHAPTER_RANGE,
        is_default: true
      },
      createdAt: project.createdAt
    }) ||
    volumeEvent.traceId !== projectEvent.traceId
  ) {
    throwProjectRecoveryMismatch(operationContext, "volume_created_event");
  }

  if (projectEvent.kindVersion === 2) {
    if (conversationEvents.length !== 0) {
      throwProjectRecoveryMismatch(operationContext, "legacy_conversation_created_event");
    }
    return { kind: "recovered", result: project };
  }

  const conversationEvent = conversationEvents[0];
  if (conversationEvents.length !== 1 || conversationEvent === undefined) {
    throwProjectRecoveryMismatch(operationContext, "conversation_created_event_count");
  }
  if (
    !hasCreationEventIdentity(conversationEvent, {
      tenantId: ctx.tenantId,
      projectId: project.id,
      streamId: `conversation:${conversation.id}`,
      kind: "conversation.created",
      kindVersion: 1,
      actorId: ctx.userId,
      entityKind: "conversation",
      entityId: conversation.id,
      payload: {
        conversation_id: conversation.id,
        project_id: project.id
      },
      createdAt: project.createdAt
    }) ||
    conversationEvent.traceId !== projectEvent.traceId
  ) {
    throwProjectRecoveryMismatch(operationContext, "conversation_created_event");
  }
  return { kind: "recovered", result: project };
}

// 「空 patch」判定（#15）：PatchProjectCommand 全字段可选，任一字段 !== undefined 即有可写内容。
// 用 Object.values 而非逐字段枚举——command 是纯数据 interface（无方法），新增可选字段时此处无需同步维护；
// 兼容两种「空」表示：路由层按定义字段条件展开（空 = 无键）与直接调用方传 { title: undefined }（键在值 undefined）。
function hasWritablePatchField(command: PatchProjectCommand): boolean {
  return Object.values(command).some((value) => value !== undefined);
}

// EventStore 对外使用稳定 snake_case 字段名；固定顺序避免调用方对象插入顺序影响审计 payload。
const PROJECT_PATCH_EVENT_FIELDS = [
  ["title", "title"],
  ["guidanceLevel", "guidance_level"],
  ["autoAdvance", "auto_advance"],
  ["monthlyCostLimitMicrounits", "monthly_cost_limit_microunits"],
  ["modelPreferences", "model_preferences"],
  ["styleConfig", "style_config"]
] as const satisfies readonly (readonly [keyof PatchProjectCommand, string])[];

function projectPatchFieldsChanged(command: Readonly<PatchProjectCommand>): readonly string[] {
  return PROJECT_PATCH_EVENT_FIELDS.filter(([domainField]) => command[domainField] !== undefined).map(
    ([, eventField]) => eventField
  );
}

export interface ProjectService {
  // 创建项目：建仓后同一 PG 事务写 project/default volume/main conversation 与三条创建事件。
  createProject(
    ctx: TenantContext,
    requestContext: RequestContext,
    command: CreateProjectCommand,
    opts: CommandContext
  ): Promise<IdempotentOutcome<ProjectRecord>>;
  // 读：跨租户由 RLS 返空；软删项目按不存在处理。
  listProjects(ctx: TenantContext, query: ProjectListQuery): Promise<Page<ProjectRecord>>;
  getProject(ctx: TenantContext, projectId: ProjectId): Promise<ProjectRecord>;
  // 非幂等写（§8.5）：直接事务 + append；命中 null → project.not_found。
  patchProject(
    ctx: TenantContext,
    requestContext: RequestContext,
    projectId: ProjectId,
    command: PatchProjectCommand
  ): Promise<ProjectRecord>;
  deleteProject(ctx: TenantContext, requestContext: RequestContext, projectId: ProjectId): Promise<void>;
}

export interface ProjectServiceDeps {
  readonly withTenantTransaction: WithTenantTransaction;
  readonly withIdempotentUnitOfWork: WithIdempotentUnitOfWork;
  readonly gitRepoProvisioner: GitRepoProvisioner;
  // domain ProjectRecord → JSON-safe 资源快照：A.08 路由注入真实 wire mapper；core 不 import wire DTO（注入而非内写）。
  readonly toProjectSnapshot: (project: ProjectRecord) => unknown;
}

export function createProjectService(deps: Readonly<ProjectServiceDeps>): ProjectService {
  return {
    createProject(ctx, requestContext, command, opts) {
      // 本次只生成候选 identity；tx1 新 key 才保存它，reclaim 会忽略候选并返回首次持久化值（#73）。
      const candidateContext: ProjectCreateOperationContextV1 = {
        v: 1,
        project_id: createUuidV7(),
        default_volume_id: createUuidV7()
      };
      const requestHash = computeRequestHash(opts.operationType, command);
      // externalEffect 成功后把已校验的持久化 identity 作为 effect 传入 tx2；禁止闭包使用本次候选 ID。
      const persistProject: IdempotentUowFn<ProjectRecord, ProjectCreateOperationContextV1> = async (
        tx,
        operationContext
      ) => {
        const projectId = operationContext.project_id;
        const defaultVolumeId = operationContext.default_volume_id;
        const mainConversationId = createUuidV7();
        const gitRepoPath = `repos/${projectId}`;
        // tx1(begin) + 建仓(钩子) 均已完成 → tx2 只做本地原子写（insert + append），不含外部 I/O。
        let project: ProjectRecord;
        try {
          project = await tx.projects.insertProject({
            id: projectId,
            tenantId: ctx.tenantId,
            title: command.title,
            templateId: command.templateId,
            guidanceLevel: command.guidanceLevel,
            autoAdvance: command.autoAdvance,
            monthlyCostLimitMicrounits:
              command.monthlyCostLimitMicrounits ?? DEFAULT_MONTHLY_COST_LIMIT_MICROUNITS,
            gitRepoPath
          });
        } catch (err) {
          // repo 稳定冲突码 → domain 终态错误（final）：UoW markFailedFinal，同 key+hash 重放原 409。
          // 翻译逻辑收敛在 translateRepositoryConflict；非该冲突码则由下方 `throw err` 原样上抛。
          translateRepositoryConflict(err, "project.title_conflict", "project.title_conflict", {
            title: command.title
          });
          throw err;
        }
        await tx.volumes.insertVolume({
          id: defaultVolumeId,
          tenantId: ctx.tenantId,
          projectId,
          volumeNumber: DEFAULT_VOLUME_NUMBER,
          title: DEFAULT_VOLUME_TITLE,
          goal: "",
          conflict: "",
          climax: "",
          hook: "",
          chapterRange: DEFAULT_VOLUME_CHAPTER_RANGE,
          relatedPlotlines: [],
          metadata: {}
        });
        await tx.conversations.insertMain({
          id: mainConversationId,
          tenantId: ctx.tenantId,
          projectId
        });
        await tx.eventStore.append({
          tenantId: ctx.tenantId,
          projectId,
          kind: "project.created",
          kindVersion: 3,
          actorType: "user",
          actorId: ctx.userId,
          entityRef: { kind: "project", id: projectId },
          payload: {
            project_id: projectId,
            title: command.title,
            template_id: command.templateId,
            git_repo_path: gitRepoPath,
            default_volume_id: defaultVolumeId,
            main_conversation_id: mainConversationId
          },
          traceId: requestContext.traceId
        });
        await tx.eventStore.append({
          tenantId: ctx.tenantId,
          projectId,
          kind: "volume.created",
          actorType: "user",
          actorId: ctx.userId,
          entityRef: { kind: "volume", id: defaultVolumeId },
          payload: {
            volume_id: defaultVolumeId,
            volume_number: DEFAULT_VOLUME_NUMBER,
            title: DEFAULT_VOLUME_TITLE,
            chapter_range: DEFAULT_VOLUME_CHAPTER_RANGE,
            is_default: true
          },
          traceId: requestContext.traceId
        });
        await tx.eventStore.append({
          tenantId: ctx.tenantId,
          projectId,
          kind: "conversation.created",
          actorType: "user",
          actorId: ctx.userId,
          entityRef: { kind: "conversation", id: mainConversationId },
          payload: {
            conversation_id: mainConversationId,
            project_id: projectId
          },
          traceId: requestContext.traceId
        });
        return project;
      };
      return deps.withIdempotentUnitOfWork<
        ProjectRecord,
        ProjectCreateOperationContextV1,
        ProjectCreateOperationContextV1
      >(
        ctx,
        {
          operationType: opts.operationType,
          idempotencyKey: opts.idempotencyKey,
          requestHash,
          successStatus: 201,
          resourceType: "project",
          resourceIdOf: (project) => project.id,
          toSnapshot: deps.toProjectSnapshot,
          operationContext: {
            initialValue: candidateContext,
            decode: (value) => ProjectCreateOperationContextV1Schema.parse(value)
          },
          // #94：failed_retryable reclaim 先在短事务核验首次 context 对应的项目、默认卷与两条创建事件。
          // 精确命中说明此前 tx2 已提交、仅成功终态被歧义连接错误覆盖；UoW 原子补回 succeeded 并直接 replay。
          recoverCommittedResult: (tx, operationContext) =>
            recoverCommittedProjectCreate(tx, ctx, command, operationContext),
          // 跨存储顺序（§8.1 / chapter-publish-spec §3.4）：建仓从 tx2 回调内上移到 tx1 与 tx2 之间的外部副作用钩子，
          // PG 业务事务不再在 Gitea HTTP 往返期间持有连接。createRepo 仍 create-or-get 幂等（迁移不改其幂等契约）；
          // replay 命中不跑钩子（避免重复建仓）；钩子失败 → markFailedRetryable（同 key 可重试，见 idempotent-uow §3.3）。
          externalEffect: async (_effectCtx, operationContext) => {
            await deps.gitRepoProvisioner.createRepo({
              gitRepoPath: `repos/${operationContext.project_id}`
            });
            return operationContext;
          },
          // 孤儿仓补偿（#10，chapter-publish-spec §3.2/§3.4）：tx2 命中 title_conflict（final）→ 同 key 重放不再跑钩子
          //（仓永久孤儿）→ UoW 在 final 失败时 best-effort 调本钩子删仓。retryable 失败不调（留给重试 reclaim 复用同仓）。
          // deleteRepo 幂等（仓不存在=已删）；失败由 UoW 吞掉经 onBackgroundError 上报，不影响返回给用户的 409。
          compensateExternalEffect: (operationContext) =>
            deps.gitRepoProvisioner.deleteRepo({
              gitRepoPath: `repos/${operationContext.project_id}`
            })
        },
        persistProject
      );
    },

    listProjects(ctx, query) {
      return deps.withTenantTransaction(ctx, (tx) => tx.projects.listProjects(query));
    },

    getProject(ctx, projectId) {
      return deps.withTenantTransaction(ctx, async (tx) => {
        const project = await tx.projects.findProjectById(projectId);
        // findProjectById 不过滤 deleted_at：仅「存在且未软删」可见；其余（不存在 / 软删 / 跨租户 RLS 返 null）按 not_found。
        if (project?.deletedAt === null) {
          return project;
        }
        throw new DomainError("project.not_found", { params: { project_id: projectId } });
      });
    },

    patchProject(ctx, requestContext, projectId, command) {
      return deps.withTenantTransaction(ctx, async (tx) => {
        // 空 patch 短路（#15，defense-in-depth）：无任何可写字段时不 UPDATE、不 append 空 payload 的
        // metadata_updated 事件、不 bump updated_at，直接回当前资源。空 PATCH 语义上是 no-op（非错误），
        // 与 apps/api 路由层短路一致（200 + 当前资源）。守卫落在 service（传输无关的不变量强制层）而非
        // 仅依赖路由：非 HTTP 调用方 / 未来别的路由若传空 command，也不能污染事件流 + 击穿 updated_at 缓存。
        // 仍强制 not_found（不存在 / 软删）：findProjectById 不滤 deleted_at，故显式判 deletedAt。
        if (!hasWritablePatchField(command)) {
          const current = await tx.projects.findProjectById(projectId);
          // 同 getProject：仅「存在且未软删」可见；null / 软删 / 跨租户 RLS 返 null 均按 not_found。
          if (current?.deletedAt === null) {
            return current;
          }
          throw new DomainError("project.not_found", { params: { project_id: projectId } });
        }
        let updated: ProjectRecord | null;
        try {
          // PatchProjectCommand 与 ProjectMetadataPatch 当前同形，直接透传（只更新带的字段）。
          updated = await tx.projects.updateProjectMetadata(projectId, command);
        } catch (err) {
          // 改名撞同租户 title 唯一（§8.4）→ 同 §8.1 映射 project.title_conflict；非该冲突码则原样上抛。
          translateRepositoryConflict(err, "project.title_conflict", "project.title_conflict", {
            title: command.title ?? null
          });
          throw err;
        }
        // updateProjectMetadata 的 where 含 isNull(deleted_at)：不存在或已软删 → null → not_found。
        if (updated === null) {
          throw new DomainError("project.not_found", { params: { project_id: projectId } });
        }
        await tx.eventStore.append({
          tenantId: ctx.tenantId,
          projectId,
          kind: "project.metadata_updated",
          actorType: "user",
          actorId: ctx.userId,
          entityRef: { kind: "project", id: projectId },
          // before/after 可选且配置可能很大；M1 至少冻结稳定字段名，供审计与订阅者精确判断变更面。
          payload: { fields_changed: projectPatchFieldsChanged(command) },
          traceId: requestContext.traceId
        });
        return updated;
      });
    },

    deleteProject(ctx, requestContext, projectId) {
      // 软删（§7.2）：不删 Gitea / 不删 EventStore；softDeleteProject 的 where 含 isNull(deleted_at)，已删再删返 null → not_found。
      return deps.withTenantTransaction(ctx, async (tx) => {
        const deleted = await tx.projects.softDeleteProject(projectId);
        if (deleted === null) {
          throw new DomainError("project.not_found", { params: { project_id: projectId } });
        }
        if (deleted.deletedAt === null) {
          throw new DomainError("system.unknown", {
            message: "softDeleteProject 返回未设置 deleted_at 的记录，违反 Repository 契约"
          });
        }
        await tx.eventStore.append({
          tenantId: ctx.tenantId,
          projectId,
          kind: "project.deleted",
          actorType: "user",
          actorId: ctx.userId,
          entityRef: { kind: "project", id: projectId },
          payload: { project_id: projectId, deleted_at: deleted.deletedAt.toISOString() },
          traceId: requestContext.traceId
        });
      });
    }
  };
}
