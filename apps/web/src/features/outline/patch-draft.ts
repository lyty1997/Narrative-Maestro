/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：从大纲节点生成表单与 revision PATCH，并保留未编辑的历史 metadata。
 */

import {
  OutlineNodeResourceSchema,
  OutlinePatchRequestSchema,
  stringifyJsonData,
  type OutlineNodeResource,
  type OutlinePatchRequest,
  type OutlineTreeNodeResource
} from "@narrative-maestro/shared";

import { parseFormJsonObject } from "../../api/operation-utils.ts";
import { equalOutlineJson, freezeOutlineJson } from "./operation-utils.ts";

export interface OutlinePatchForm {
  readonly title: string;
  readonly body: string;
  readonly order_index: string;
  readonly metadata: string;
}

export class OutlinePatchInputError extends Error {
  override readonly name = "OutlinePatchInputError";
}

// eslint-disable-next-line @typescript-eslint/no-unused-vars -- 从投影中剔除 children。
export function outlineNodeFields({ children, ...fields }: OutlineTreeNodeResource): OutlineNodeResource {
  // children 属于整棵树的投影，不能写入单节点快照或参与 revision 对账。
  return fields;
}

/** 复制并冻结独立快照，不能冻结权威 query cache 里的对象。 */
export function snapshotOutlineNode(node: unknown): OutlineNodeResource {
  const parsed = OutlineNodeResourceSchema.parse(node);
  const metadata: unknown = JSON.parse(stringifyJsonData(parsed.metadata));
  const snapshot = OutlineNodeResourceSchema.parse({ ...parsed, metadata });
  freezeOutlineJson(snapshot.metadata);
  return Object.freeze(snapshot);
}

export function outlinePatchFormFromNode(node: OutlineNodeResource): OutlinePatchForm {
  return Object.freeze({
    title: node.title,
    body: node.body,
    order_index: String(node.order_index),
    metadata: stringifyJsonData(node.metadata)
  });
}

/** 从原始字段判断 dirty，再让 shared schema 规范化并验证目标值。 */
export function outlinePatchBodyFromForm(
  node: OutlineNodeResource,
  original: OutlinePatchForm,
  form: OutlinePatchForm
): OutlinePatchRequest {
  const order = form.order_index.trim();
  if (!/^\d+$/u.test(order) || Number(order) > 1_000_000)
    throw new OutlinePatchInputError("排列顺序请填写 0 到 1000000 之间的整数。");
  const parsed = OutlinePatchRequestSchema.safeParse({
    revision: node.revision,
    ...(form.title === original.title ? {} : { title: form.title }),
    ...(form.body === original.body ? {} : { body: form.body }),
    ...(form.order_index === original.order_index ? {} : { order_index: Number(order) }),
    ...(form.metadata === original.metadata
      ? {}
      : { metadata: parseFormJsonObject(form.metadata, "段落补充说明", OutlinePatchInputError) })
  });
  if (!parsed.success)
    throw new OutlinePatchInputError("请检查标题和内容。标题最多 120 个字，正文最多 2 万个字。");
  const candidate = parsed.data;
  const body: OutlinePatchRequest = {
    revision: candidate.revision,
    ...(candidate.title === undefined || candidate.title === node.title ? {} : { title: candidate.title }),
    ...(candidate.body === undefined || candidate.body === node.body ? {} : { body: candidate.body }),
    ...(candidate.order_index === undefined || candidate.order_index === node.order_index
      ? {}
      : { order_index: candidate.order_index }),
    ...(candidate.metadata === undefined || equalOutlineJson(candidate.metadata, node.metadata)
      ? {}
      : { metadata: candidate.metadata })
  };
  if (body.metadata !== undefined) freezeOutlineJson(body.metadata);
  return Object.freeze(body);
}
