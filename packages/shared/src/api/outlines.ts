/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：定义大纲节点、递归树、受限命令和错误响应的共享 wire 契约。
 */

import { z } from "zod";

import { UuidSchema } from "./common.ts";
import type { ErrorParams } from "./errors.ts";
import { createBoundedJsonObjectSchema, JsonObjectSchema } from "./json-object.ts";
import { PostgresTextSchema } from "./postgres.ts";

const RevisionSchema = z.number().int().min(1).max(2_147_483_647);
const OrderIndexSchema = z.number().int().min(0).max(1_000_000);
// 负向前瞻要求真正的字符串结尾；JS 的 $ 单独使用时会接受末尾换行。
const NodeTypeSchema = z
  .string()
  .max(64)
  .regex(/^[a-z][a-z0-9_]*(?![\s\S])/u);
const TitleInputSchema = PostgresTextSchema.trim().min(1).max(120);
const BodyInputSchema = PostgresTextSchema.max(20_000);
const MetadataInputSchema = createBoundedJsonObjectSchema(32 * 1024);

export const OutlineNodeResourceSchema = z
  .object({
    id: UuidSchema,
    project_id: UuidSchema,
    parent_id: UuidSchema.nullable(),
    order_index: OrderIndexSchema,
    node_type: NodeTypeSchema,
    title: z.string().min(1).max(120),
    body: z.string().max(20_000),
    metadata: JsonObjectSchema,
    revision: RevisionSchema
  })
  .strict();
export type OutlineNodeResource = z.infer<typeof OutlineNodeResourceSchema>;
// revision conflict 的 current 是同一 flat resource，不另造一份字段定义。
export const OutlineRevisionConflictCurrentSchema = OutlineNodeResourceSchema;
export type OutlineRevisionConflictCurrent = z.infer<typeof OutlineRevisionConflictCurrentSchema>;

type RecursiveOutlineNode = OutlineNodeResource & { children: RecursiveOutlineNode[] };
const OutlineTreeNodeShallowSchema = OutlineNodeResourceSchema.extend({
  children: z.array(z.unknown())
}).strict();

// 递归类型通过 lazy 延迟构造；运行时逐节点校验，避免合法深树让 Zod 递归调用栈溢出。
export const OutlineTreeNodeResourceSchema: z.ZodType<RecursiveOutlineNode> = z.lazy(() =>
  z.unknown().transform((value, ctx) => {
    const roots: RecursiveOutlineNode[] = [];
    const seen = new WeakSet<object>();
    const ids = new Set<string>();
    const pending: {
      value: unknown;
      destination: RecursiveOutlineNode[];
      parentId: string | undefined;
      projectId: string | undefined;
    }[] = [{ value, destination: roots, parentId: undefined, projectId: undefined }];
    while (pending.length > 0) {
      const work = pending.pop();
      if (work === undefined) break;
      if (typeof work.value !== "object" || work.value === null || seen.has(work.value)) {
        ctx.addIssue({ code: "custom", message: "大纲树节点无效、循环或重复引用" });
        return z.NEVER;
      }
      seen.add(work.value);
      const parsed = OutlineTreeNodeShallowSchema.safeParse(work.value);
      if (!parsed.success) {
        ctx.addIssue({ code: "custom", message: "大纲树节点形状非法" });
        return z.NEVER;
      }
      const { children, ...fields } = parsed.data;
      const id = fields.id.toLowerCase();
      const projectId = fields.project_id.toLowerCase();
      const parentId = fields.parent_id?.toLowerCase();
      const previous = work.destination.at(-1);
      if (
        ids.has(id) ||
        (work.projectId !== undefined && projectId !== work.projectId) ||
        (work.parentId !== undefined && parentId !== work.parentId) ||
        (previous !== undefined &&
          (previous.order_index > fields.order_index ||
            (previous.order_index === fields.order_index && previous.id.toLowerCase() > id)))
      ) {
        ctx.addIssue({ code: "custom", message: "大纲子树的身份、归属或顺序不一致" });
        return z.NEVER;
      }
      ids.add(id);
      const node: RecursiveOutlineNode = { ...fields, children: [] };
      work.destination.push(node);
      for (let index = children.length - 1; index >= 0; index -= 1) {
        pending.push({ value: children[index], destination: node.children, parentId: id, projectId });
      }
    }
    const root = roots[0];
    if (root === undefined) {
      ctx.addIssue({ code: "custom", message: "缺少大纲树节点" });
      return z.NEVER;
    }
    return root;
  })
);
export type OutlineTreeNodeResource = z.infer<typeof OutlineTreeNodeResourceSchema>;

// 节点 schema 负责递归形状；完整响应另验证项目、父子关系、节点身份和同层顺序。
export const OutlineTreeResponseSchema = z
  .object({ project_id: UuidSchema, nodes: z.array(OutlineTreeNodeResourceSchema) })
  .strict()
  .superRefine((tree, ctx) => {
    const ids = new Set<string>();
    const projectId = tree.project_id.toLowerCase();
    const pending: { nodes: readonly RecursiveOutlineNode[]; parentId: string | null }[] = [
      { nodes: tree.nodes, parentId: null }
    ];
    while (pending.length > 0) {
      const group = pending.pop();
      if (group === undefined) break;
      let previous: RecursiveOutlineNode | undefined;
      for (const node of group.nodes) {
        const id = node.id.toLowerCase();
        if (ids.has(id)) {
          ctx.addIssue({ code: "custom", path: ["nodes"], message: "大纲树包含重复节点身份" });
          return;
        }
        ids.add(id);
        const parentId = node.parent_id === null ? null : node.parent_id.toLowerCase();
        if (node.project_id.toLowerCase() !== projectId || parentId !== group.parentId) {
          ctx.addIssue({ code: "custom", path: ["nodes"], message: "大纲树的项目或父节点归属不一致" });
          return;
        }
        if (
          previous !== undefined &&
          (previous.order_index > node.order_index ||
            (previous.order_index === node.order_index && previous.id.toLowerCase() > id))
        ) {
          ctx.addIssue({ code: "custom", path: ["nodes"], message: "大纲同级节点顺序不正确" });
          return;
        }
        previous = node;
        pending.push({ nodes: node.children, parentId: id });
      }
    }
  });
export type OutlineTreeResponse = z.infer<typeof OutlineTreeResponseSchema>;

export const OutlineCreateRequestSchema = z
  .object({
    parent_id: UuidSchema.nullable().optional().default(null),
    node_type: NodeTypeSchema,
    title: TitleInputSchema,
    body: BodyInputSchema.optional().default(""),
    order_index: OrderIndexSchema.optional(),
    metadata: MetadataInputSchema.optional().default({})
  })
  .strict();
// 公开请求类型保留 wire 可省略字段；解析后的类型反映已填充的默认值。
export type OutlineCreateRequest = z.input<typeof OutlineCreateRequestSchema>;
export type ParsedOutlineCreateRequest = z.output<typeof OutlineCreateRequestSchema>;

export const OutlinePatchRequestSchema = z
  .object({
    revision: RevisionSchema,
    title: TitleInputSchema.optional(),
    body: BodyInputSchema.optional(),
    order_index: OrderIndexSchema.optional(),
    metadata: MetadataInputSchema.optional()
  })
  .strict();
export type OutlinePatchRequest = z.infer<typeof OutlinePatchRequestSchema>;

export const OutlineDeleteRequestSchema = z.object({ revision: RevisionSchema }).strict();
export type OutlineDeleteRequest = z.infer<typeof OutlineDeleteRequestSchema>;
export const OutlineDeleteResponseSchema = z
  .object({ deleted: z.literal(true), outline_id: UuidSchema, revision: RevisionSchema })
  .strict();
export type OutlineDeleteResponse = z.infer<typeof OutlineDeleteResponseSchema>;

const ErrorParamsSchema = z.custom<ErrorParams>((value) => {
  const object = JsonObjectSchema.safeParse(value);
  if (!object.success) return false;
  try {
    return Object.values(object.data).every(
      (item) =>
        item === null ||
        typeof item === "string" ||
        typeof item === "boolean" ||
        (typeof item === "number" && Number.isFinite(item))
    );
  } catch {
    return false;
  }
});
const errorEnvelope = { params: ErrorParamsSchema, request_id: UuidSchema, trace_id: UuidSchema };

export const OutlineErrorResponseSchema = z
  .discriminatedUnion("error_code", [
    z
      .object({
        ...errorEnvelope,
        error_code: z.literal("outline.revision_conflict"),
        current: OutlineRevisionConflictCurrentSchema
      })
      .strict(),
    z
      .object({
        ...errorEnvelope,
        error_code: z.enum(["outline.not_found", "outline.order_conflict", "outline.has_children"])
      })
      .strict()
  ])
  .superRefine((error, ctx) => {
    if (error.error_code !== "outline.revision_conflict" || !Object.hasOwn(error.params, "outline_id"))
      return;
    const id = error.params["outline_id"];
    if (typeof id !== "string" || id.toLowerCase() !== error.current.id.toLowerCase()) {
      ctx.addIssue({ code: "custom", path: ["current", "id"], message: "冲突 current 与 outline_id 不一致" });
    }
  });
export type OutlineErrorResponse = z.infer<typeof OutlineErrorResponseSchema>;
