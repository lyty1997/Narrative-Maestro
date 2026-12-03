/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：校验活动大纲节点闭包并确定性构建项目树。
 */

import type { ProjectId, TenantContext } from "../context.ts";
import type { WithTenantTransaction } from "../db/transaction.ts";
import type { OutlineRecord } from "../domain/records.ts";
import { DomainError } from "../errors.ts";

export interface OutlineTreeNode {
  readonly record: OutlineRecord;
  readonly children: readonly OutlineTreeNode[];
}

export interface OutlineTree {
  readonly projectId: ProjectId;
  readonly nodes: readonly OutlineTreeNode[];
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
}

export function createOutlineService(deps: {
  readonly withTenantTransaction: WithTenantTransaction;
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
    }
  };
}
