/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：校验活动大纲节点闭包并确定性构建项目树。
 */

import { createUuidV7 } from "@narrative-maestro/shared";

import type { CommandContext, OutlineId, ProjectId, RequestContext, TenantContext } from "../context.ts";
import type {
  IdempotentOutcome,
  TenantDb,
  WithIdempotentUnitOfWork,
  WithTenantTransaction
} from "../db/transaction.ts";
import type { CreateOutlineCommand, DeleteOutlineCommand, PatchOutlineCommand } from "../domain/commands.ts";
import type { OutlineRecord, ProjectRecord } from "../domain/records.ts";
import { ConflictDomainError, DomainError } from "../errors.ts";
import { translateRepositoryConflict } from "./conflict-translation.ts";
import { jsonValuesEqual } from "./json-semantics.ts";
import { outlineCopy } from "./material-snapshot.ts";
import { computeRequestHash } from "./request-hash.ts";

const MAX_ORDER_INDEX = 1_000_000;

export interface OutlineTreeNode {
  readonly record: OutlineRecord;
  readonly children: readonly OutlineTreeNode[];
}

export interface OutlineTree {
  readonly projectId: ProjectId;
  readonly nodes: readonly OutlineTreeNode[];
}

export interface OutlineDeleteResult {
  readonly outlineId: OutlineId;
  readonly revision: number;
}

interface MutableNode {
  readonly record: OutlineRecord;
  readonly children: MutableNode[];
}

/** 只接受完整且同属指定项目的活动集合；任何损坏都不能转成部分树。 */
export function buildOutlineTree(
  projectId: ProjectId,
  tenantId: string,
  rows: readonly OutlineRecord[]
): OutlineTree {
  const projectKey = projectId.toLowerCase();
  const tenantKey = tenantId.toLowerCase();
  const byId = new Map<string, MutableNode>();
  for (const record of rows) {
    const id = record.id.toLowerCase();
    if (
      byId.has(id) ||
      record.projectId.toLowerCase() !== projectKey ||
      record.tenantId.toLowerCase() !== tenantKey ||
      record.deletedAt !== null
    ) {
      throw new Error("活动大纲节点身份或归属不一致");
    }
    byId.set(id, { record, children: [] });
  }

  const roots: MutableNode[] = [];
  for (const node of byId.values()) {
    const parentId = node.record.parentId;
    if (parentId === null) {
      roots.push(node);
      continue;
    }
    const parent = byId.get(parentId.toLowerCase());
    if (parent === undefined) throw new Error("活动大纲缺少父节点");
    parent.children.push(node);
  }

  const compare = (a: MutableNode, b: MutableNode): number => {
    if (a.record.orderIndex !== b.record.orderIndex) return a.record.orderIndex - b.record.orderIndex;
    const left = a.record.id.toLowerCase();
    const right = b.record.id.toLowerCase();
    return left < right ? -1 : left > right ? 1 : 0;
  };
  const pending = [...roots];
  let visited = 0;
  roots.sort(compare);
  while (pending.length > 0) {
    const node = pending.pop();
    if (node === undefined) break;
    visited += 1;
    node.children.sort(compare);
    for (const child of node.children) pending.push(child);
  }
  // 每行只有一个 parent；在 parent 已闭合且 ID 唯一的图中，任何未由 roots 消费的行都属于环或其后代。
  if (visited !== rows.length) throw new Error("活动大纲包含环或不可达节点");
  return { projectId, nodes: roots };
}

export interface OutlineService {
  getTree(ctx: TenantContext, projectId: ProjectId): Promise<OutlineTree>;
  createOutline(
    ctx: TenantContext,
    requestContext: RequestContext,
    command: CreateOutlineCommand,
    opts: CommandContext
  ): Promise<IdempotentOutcome<OutlineRecord>>;
  patchOutline(
    ctx: TenantContext,
    requestContext: RequestContext,
    command: PatchOutlineCommand
  ): Promise<OutlineRecord>;
  deleteOutline(
    ctx: TenantContext,
    requestContext: RequestContext,
    command: DeleteOutlineCommand,
    opts: CommandContext
  ): Promise<IdempotentOutcome<OutlineDeleteResult>>;
}

function outlineNotFound(outlineId: OutlineId): DomainError {
  return new DomainError("outline.not_found", { params: { outline_id: outlineId } });
}

// 同级排号由项目行（根）或父节点行（子）串行化，所有入口均先锁项目再锁节点。
async function lockSiblingGroup(
  tx: TenantDb,
  projectId: ProjectId,
  parentId: OutlineId | null,
  missingProject: () => DomainError,
  missingNode: (id: OutlineId) => DomainError,
  reorderingId?: OutlineId
): Promise<ProjectRecord> {
  const project = await tx.projects.lockActiveProjectById(projectId, parentId === null ? "update" : "share");
  if (project === null) throw missingProject();
  if (parentId !== null) {
    // 与 Rule 引用校验一样按 UUID 升序取节点锁。同毫秒创建的子节点可能排在父节点之前，
    // 此时须提前取得本会由 UPDATE 获取的子锁，避免与同时引用父子的 Rule 互等。
    if (reorderingId !== undefined && reorderingId < parentId.toLowerCase()) {
      const target = await tx.outlines.lockActiveById(reorderingId);
      if (target === null) throw missingNode(reorderingId);
    }
    const parent = await tx.outlines.lockActiveById(parentId);
    if (
      parent?.projectId.toLowerCase() !== project.id.toLowerCase() ||
      parent.tenantId.toLowerCase() !== project.tenantId.toLowerCase()
    )
      throw missingNode(parentId);
  }
  return project;
}

function outlineRevisionConflict(
  current: OutlineRecord,
  outlineId: OutlineId,
  expectedRevision: number,
  toSnapshot: (outline: OutlineRecord) => unknown
): ConflictDomainError<"outline.revision_conflict"> {
  return new ConflictDomainError("outline.revision_conflict", toSnapshot(current), {
    params: { outline_id: outlineId, expected_revision: expectedRevision, actual_revision: current.revision }
  });
}

function changedFields(
  current: OutlineRecord,
  command: PatchOutlineCommand
): {
  readonly patch: {
    title?: string;
    body?: string;
    metadata?: Readonly<Record<string, unknown>>;
    orderIndex?: number;
  };
  readonly names: readonly string[];
} {
  const patch: {
    title?: string;
    body?: string;
    metadata?: Readonly<Record<string, unknown>>;
    orderIndex?: number;
  } = {};
  const names: string[] = [];
  if (command.title !== undefined && command.title !== current.title) {
    patch.title = command.title;
    names.push("title");
  }
  if (command.body !== undefined && command.body !== current.body) {
    patch.body = command.body;
    names.push("body");
  }
  if (command.metadata !== undefined && !jsonValuesEqual(command.metadata, current.metadata)) {
    patch.metadata = command.metadata;
    names.push("metadata");
  }
  if (command.orderIndex !== undefined && command.orderIndex !== current.orderIndex) {
    patch.orderIndex = command.orderIndex;
    names.push("order_index");
  }
  return { patch, names };
}

export function createOutlineService(deps: {
  readonly withTenantTransaction: WithTenantTransaction;
  readonly withIdempotentUnitOfWork: WithIdempotentUnitOfWork;
  readonly toOutlineSnapshot: (outline: OutlineRecord) => unknown;
  readonly toOutlineDeleteSnapshot: (result: OutlineDeleteResult) => unknown;
}): OutlineService {
  return {
    getTree(ctx, projectId) {
      return deps.withTenantTransaction(ctx, async (tx) => {
        const project = await tx.projects.findProjectById(projectId);
        if (project?.deletedAt !== null) {
          throw new DomainError("project.not_found", { params: { project_id: projectId } });
        }
        const rows = await tx.outlines.listActiveByProject(project.id);
        return buildOutlineTree(project.id, ctx.tenantId, rows);
      });
    },
    createOutline(ctx, requestContext, command, opts) {
      // UUID 格式允许大小写；先规范化并冻结 metadata，使 hash 和后续实际写入对应同一份意图。
      const intent: CreateOutlineCommand = {
        ...command,
        projectId: command.projectId.toLowerCase(),
        parentId: command.parentId?.toLowerCase() ?? null,
        metadata: structuredClone(command.metadata)
      };
      const outlineId = createUuidV7();
      const requestHash = computeRequestHash(opts.operationType, intent);
      return deps.withIdempotentUnitOfWork(
        ctx,
        {
          operationType: opts.operationType,
          idempotencyKey: opts.idempotencyKey,
          requestHash,
          successStatus: 201,
          resourceType: "outline",
          resourceIdOf: (outline) => outline.id,
          toSnapshot: deps.toOutlineSnapshot
        },
        async (tx) => {
          const project = await lockSiblingGroup(
            tx,
            intent.projectId,
            intent.parentId,
            () => new DomainError("project.not_found", { params: { project_id: intent.projectId } }),
            outlineNotFound
          );
          const last =
            intent.orderIndex === undefined
              ? await tx.outlines.findLastSibling(project.id, intent.parentId)
              : null;
          const orderIndex = intent.orderIndex ?? (last === null ? 0 : last.orderIndex + 1);
          const conflictParams = {
            project_id: project.id,
            parent_id: intent.parentId,
            order_index: orderIndex
          };
          // 当前 sibling 已位于上界时不存在合法追加位置，按既有排序冲突拒绝，不落非法行。
          if (orderIndex > MAX_ORDER_INDEX)
            throw new DomainError("outline.order_conflict", { params: conflictParams });
          let outline: OutlineRecord;
          try {
            outline = await tx.outlines.insertOutline({
              id: outlineId,
              tenantId: ctx.tenantId,
              projectId: project.id,
              parentId: intent.parentId,
              orderIndex,
              nodeType: intent.nodeType,
              title: intent.title,
              body: intent.body,
              metadata: intent.metadata
            });
          } catch (err) {
            translateRepositoryConflict(
              err,
              "outline.order_conflict",
              "outline.order_conflict",
              conflictParams
            );
            throw err;
          }
          await tx.materials.recordEdit(ctx, null, outlineCopy(outline));
          await tx.eventStore.append({
            tenantId: ctx.tenantId,
            projectId: project.id,
            kind: "outline.node_created",
            actorType: "user",
            actorId: ctx.userId,
            entityRef: { kind: "outline", id: outline.id },
            payload: {
              outline_id: outline.id,
              parent_id: outline.parentId,
              node_type: outline.nodeType,
              order_index: outline.orderIndex,
              revision: outline.revision
            },
            traceId: requestContext.traceId
          });
          return outline;
        }
      );
    },
    patchOutline(ctx, requestContext, command) {
      const intent: PatchOutlineCommand = {
        ...command,
        outlineId: command.outlineId.toLowerCase(),
        ...(command.metadata === undefined ? {} : { metadata: structuredClone(command.metadata) })
      };
      const notFound = (): DomainError => outlineNotFound(intent.outlineId);
      const conflict = (current: OutlineRecord): ConflictDomainError<"outline.revision_conflict"> =>
        outlineRevisionConflict(current, intent.outlineId, intent.revision, deps.toOutlineSnapshot);
      return deps.withTenantTransaction(ctx, async (tx) => {
        const initial = await tx.outlines.findActiveById(intent.outlineId);
        if (initial === null) throw notFound();
        // initial 只用来定位不可变的 project/parent；等待期间 revision 和 orderIndex 都可能变化。
        const project =
          intent.orderIndex !== undefined
            ? await lockSiblingGroup(
                tx,
                initial.projectId,
                initial.parentId,
                notFound,
                notFound,
                intent.outlineId
              )
            : await tx.projects.lockActiveProjectById(initial.projectId, "share");
        if (project === null) throw notFound();
        const current = await tx.outlines.findActiveById(intent.outlineId);
        if (
          current?.projectId.toLowerCase() !== project.id.toLowerCase() ||
          current.tenantId.toLowerCase() !== ctx.tenantId.toLowerCase()
        )
          throw notFound();
        if (current.revision !== intent.revision) throw conflict(current);
        const changes = changedFields(current, intent);
        if (changes.names.length === 0) return current;

        let updated: OutlineRecord | null;
        try {
          updated = await tx.outlines.updateOutline({
            outlineId: intent.outlineId,
            expectedRevision: intent.revision,
            ...changes.patch
          });
        } catch (err) {
          translateRepositoryConflict(err, "outline.order_conflict", "outline.order_conflict", {
            outline_id: intent.outlineId,
            project_id: current.projectId,
            parent_id: current.parentId,
            order_index: intent.orderIndex ?? current.orderIndex
          });
          throw err;
        }
        if (updated === null) {
          const latest = await tx.outlines.findActiveById(intent.outlineId);
          if (latest === null) throw notFound();
          if (latest.revision !== intent.revision) throw conflict(latest);
          if (changedFields(latest, intent).names.length === 0) return latest;
          throw new Error("Outline CAS 未更新且当前 revision 仍匹配");
        }
        // 先比较版本并锁定材料，再为旧行追加保全引用，和收尾替换保持同一锁序。失败时整笔回滚。
        if (changes.patch.body === "" && current.body !== "") {
          await tx.materials.retain({
            ...ctx,
            ...outlineCopy(current),
            operation: "before_replace",
            name: null,
            traceId: requestContext.traceId
          });
        }
        await tx.materials.recordEdit(ctx, outlineCopy(current), outlineCopy(updated));
        await tx.eventStore.append({
          tenantId: ctx.tenantId,
          projectId: updated.projectId,
          kind: "outline.node_updated",
          actorType: "user",
          actorId: ctx.userId,
          entityRef: { kind: "outline", id: updated.id },
          payload: {
            outline_id: updated.id,
            before_revision: current.revision,
            after_revision: updated.revision,
            fields_changed: changes.names
          },
          traceId: requestContext.traceId
        });
        return updated;
      });
    },
    deleteOutline(ctx, requestContext, command, opts) {
      const intent: DeleteOutlineCommand = {
        outlineId: command.outlineId.toLowerCase(),
        revision: command.revision
      };
      const notFound = (): DomainError => outlineNotFound(intent.outlineId);
      const conflict = (current: OutlineRecord): ConflictDomainError<"outline.revision_conflict"> =>
        outlineRevisionConflict(current, intent.outlineId, intent.revision, deps.toOutlineSnapshot);
      return deps.withIdempotentUnitOfWork(
        ctx,
        {
          operationType: opts.operationType,
          idempotencyKey: opts.idempotencyKey,
          requestHash: computeRequestHash(opts.operationType, intent),
          successStatus: 200,
          resourceType: "outline",
          resourceIdOf: (result) => result.outlineId,
          toSnapshot: deps.toOutlineDeleteSnapshot
        },
        async (tx) => {
          const initial = await tx.outlines.findActiveById(intent.outlineId);
          if (initial === null) throw notFound();
          const project = await tx.projects.lockActiveProjectById(initial.projectId, "share");
          if (project === null) throw notFound();
          // create-child 与 delete-target 必须锁同一行；revision 与子节点检查均在锁内。
          const current = await tx.outlines.lockActiveById(intent.outlineId);
          if (
            current?.projectId.toLowerCase() !== project.id.toLowerCase() ||
            current.tenantId.toLowerCase() !== ctx.tenantId.toLowerCase()
          )
            throw notFound();
          if (current.revision !== intent.revision) throw conflict(current);
          if (await tx.outlines.hasActiveChildren(current.projectId, current.id)) {
            throw new DomainError("outline.has_children", { params: { outline_id: current.id } });
          }
          const deleted = await tx.outlines.softDeleteOutline({
            outlineId: current.id,
            expectedRevision: intent.revision
          });
          if (deleted === null) {
            const latest = await tx.outlines.findActiveById(intent.outlineId);
            if (latest === null) throw notFound();
            if (latest.revision !== intent.revision) throw conflict(latest);
            throw new Error("Outline 叶子删除 CAS 未更新且当前 revision 仍匹配");
          }
          await tx.eventStore.append({
            tenantId: ctx.tenantId,
            projectId: deleted.projectId,
            kind: "outline.node_deleted",
            actorType: "user",
            actorId: ctx.userId,
            entityRef: { kind: "outline", id: deleted.id },
            payload: {
              outline_id: deleted.id,
              before_revision: current.revision,
              after_revision: deleted.revision,
              parent_id: deleted.parentId,
              order_index: deleted.orderIndex
            },
            traceId: requestContext.traceId
          });
          return { outlineId: deleted.id, revision: deleted.revision };
        }
      );
    }
  };
}
