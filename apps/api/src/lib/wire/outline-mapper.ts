/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：将完整领域大纲树映射并校验为共享 wire 契约。
 */

import type {
  OutlineDeleteResult,
  OutlineRecord,
  OutlineTree,
  OutlineTreeNode
} from "@narrative-maestro/core";
import {
  OutlineDeleteResponseSchema,
  OutlineNodeResourceSchema,
  OutlineTreeResponseSchema
} from "@narrative-maestro/shared";
import type {
  OutlineNodeResource,
  OutlineDeleteResponse,
  OutlineTreeNodeResource,
  OutlineTreeResponse
} from "@narrative-maestro/shared";

export function outlineDeleteToResponse(result: Readonly<OutlineDeleteResult>): OutlineDeleteResponse {
  return OutlineDeleteResponseSchema.parse({
    deleted: true,
    outline_id: result.outlineId,
    revision: result.revision
  });
}

function outlineRecordFields(record: Readonly<OutlineRecord>) {
  return {
    id: record.id,
    project_id: record.projectId,
    parent_id: record.parentId,
    order_index: record.orderIndex,
    node_type: record.nodeType,
    title: record.title,
    body: record.body,
    metadata: record.metadata,
    revision: record.revision
  };
}

export function outlineRecordToResource(record: Readonly<OutlineRecord>): OutlineNodeResource {
  return OutlineNodeResourceSchema.parse(outlineRecordFields(record));
}

export function outlineTreeToResponse(tree: Readonly<OutlineTree>): OutlineTreeResponse {
  const nodes: OutlineTreeNodeResource[] = [];
  const pending: { source: OutlineTreeNode; destination: OutlineTreeNodeResource[] }[] = [];
  const seen = new WeakSet<object>();
  for (let index = tree.nodes.length - 1; index >= 0; index -= 1) {
    const source = tree.nodes[index];
    if (source !== undefined) pending.push({ source, destination: nodes });
  }
  while (pending.length > 0) {
    const work = pending.pop();
    if (work === undefined) break;
    if (seen.has(work.source)) throw new Error("大纲树包含循环或重复节点引用");
    seen.add(work.source);
    // 完整树 schema 会逐节点校验并快照 metadata；此处不再复制同一份宽对象。
    const fields = outlineRecordFields(work.source.record);
    const node: OutlineTreeNodeResource = { ...fields, children: [] };
    work.destination.push(node);
    for (let index = work.source.children.length - 1; index >= 0; index -= 1) {
      const source = work.source.children[index];
      if (source !== undefined) pending.push({ source, destination: node.children });
    }
  }
  return OutlineTreeResponseSchema.parse({ project_id: tree.projectId, nodes });
}
