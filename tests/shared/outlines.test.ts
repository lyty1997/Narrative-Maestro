/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：验证 Outline 的共享 wire schema、递归树和错误封套。
 */

import { describe, expect, it } from "vitest";

import {
  ERROR_HTTP_STATUS,
  OutlineCreateRequestSchema,
  OutlineDeleteRequestSchema,
  OutlineDeleteResponseSchema,
  OutlineErrorResponseSchema,
  OutlineNodeResourceSchema,
  OutlinePatchRequestSchema,
  OutlineRevisionConflictCurrentSchema,
  OutlineTreeNodeResourceSchema,
  OutlineTreeResponseSchema
} from "@narrative-maestro/shared";

const PROJECT = "00000000-0000-4000-8000-000000000100";
const ROOT = "00000000-0000-7000-8000-000000000200";
const CHILD = "00000000-0000-7000-8000-000000000300";
const ID = "00000000-0000-7000-8000-000000000400";
const root = {
  id: ROOT,
  project_id: PROJECT,
  parent_id: null,
  order_index: 0,
  node_type: "act",
  title: "第一幕",
  body: "",
  metadata: {},
  revision: 1
} as const;
const child = { ...root, id: CHILD, parent_id: ROOT, node_type: "volume_scope", title: "第一卷" };
const tree = { project_id: PROJECT, nodes: [{ ...root, children: [{ ...child, children: [] }] }] };

describe("Outline 公开 wire 契约", () => {
  it("接受空树、递归树和无子树节点；非 v7 的合法 UUID 保持兼容", () => {
    expect(OutlineTreeResponseSchema.parse({ project_id: PROJECT, nodes: [] })).toEqual({
      project_id: PROJECT,
      nodes: []
    });
    expect(OutlineTreeResponseSchema.parse(tree)).toEqual(tree);
    expect(OutlineTreeNodeResourceSchema.safeParse(tree.nodes[0]).success).toBe(true);
    expect(OutlineNodeResourceSchema.parse(child)).toEqual(child);
    expect(OutlineRevisionConflictCurrentSchema.parse(child)).toEqual(child);
    expect(OutlineNodeResourceSchema.safeParse({ ...child, children: [] }).success).toBe(false);
  });

  it("create 缺省 parent/body/metadata，PATCH 只接受可变字段", () => {
    expect(OutlineCreateRequestSchema.parse({ node_type: "act", title: "  标题  " })).toEqual({
      parent_id: null,
      node_type: "act",
      title: "标题",
      body: "",
      metadata: {}
    });
    expect(OutlineCreateRequestSchema.parse({ parent_id: null, node_type: "act", title: "标题" })).toEqual({
      parent_id: null,
      node_type: "act",
      title: "标题",
      body: "",
      metadata: {}
    });
    expect(OutlinePatchRequestSchema.parse({ revision: 2, title: "  新标题  ", order_index: 3 })).toEqual({
      revision: 2,
      title: "新标题",
      order_index: 3
    });
    expect(OutlinePatchRequestSchema.safeParse({ revision: 1, parent_id: ROOT }).success).toBe(false);
    expect(OutlinePatchRequestSchema.safeParse({ revision: 1, node_type: "act" }).success).toBe(false);
    expect(OutlinePatchRequestSchema.safeParse({ revision: 1, tenant_id: ID }).success).toBe(false);
  });

  it("delete 请求与响应固定 revision 和资源身份", () => {
    expect(OutlineDeleteRequestSchema.parse({ revision: 3 })).toEqual({ revision: 3 });
    expect(OutlineDeleteResponseSchema.parse({ deleted: true, outline_id: ROOT, revision: 4 })).toEqual({
      deleted: true,
      outline_id: ROOT,
      revision: 4
    });
    expect(OutlineDeleteRequestSchema.safeParse({ revision: 0 }).success).toBe(false);
    expect(
      OutlineDeleteResponseSchema.safeParse({ deleted: false, outline_id: ROOT, revision: 4 }).success
    ).toBe(false);
  });

  it("拒绝非法 UUID、节点类型、文本、顺序和 JSON metadata", () => {
    const base = { node_type: "act", title: "标题" };
    for (const invalid of ["Act", "act-1", "act\n", "a".repeat(65), ""]) {
      expect(OutlineCreateRequestSchema.safeParse({ ...base, node_type: invalid }).success).toBe(false);
    }
    for (const invalid of [-1, 1_000_001, 0.5]) {
      expect(OutlineCreateRequestSchema.safeParse({ ...base, order_index: invalid }).success).toBe(false);
    }
    expect(OutlineCreateRequestSchema.safeParse({ ...base, parent_id: "not-a-uuid" }).success).toBe(false);
    expect(OutlineCreateRequestSchema.safeParse({ ...base, title: " " }).success).toBe(false);
    expect(OutlineCreateRequestSchema.safeParse({ ...base, title: "a".repeat(121) }).success).toBe(false);
    expect(OutlineCreateRequestSchema.safeParse({ ...base, body: "a".repeat(20_001) }).success).toBe(false);
    expect(OutlineCreateRequestSchema.safeParse({ ...base, body: "坏\u0000文本" }).success).toBe(false);
    expect(OutlineCreateRequestSchema.safeParse({ ...base, metadata: [] }).success).toBe(false);
    expect(
      OutlineCreateRequestSchema.safeParse({ ...base, metadata: { text: "a".repeat(32_768) } }).success
    ).toBe(false);
    expect(
      OutlineCreateRequestSchema.safeParse({ ...base, metadata: { ["__proto__"]: { bad: "\u0000" } } })
        .success
    ).toBe(false);
    const exact = { text: "a".repeat(32 * 1024 - 11) };
    expect(OutlineCreateRequestSchema.safeParse({ ...base, metadata: exact }).success).toBe(true);
    expect(
      OutlineCreateRequestSchema.safeParse({ ...base, metadata: { text: `${exact.text}a` } }).success
    ).toBe(false);
  });

  it("拒绝损坏的递归节点、非根顶层、跨项目或指错父节点", () => {
    expect(OutlineTreeResponseSchema.safeParse({ project_id: PROJECT, nodes: [{ ...root }] }).success).toBe(
      false
    );
    expect(
      OutlineTreeResponseSchema.safeParse({ project_id: PROJECT, nodes: [{ ...child, children: [] }] })
        .success
    ).toBe(false);
    expect(
      OutlineTreeResponseSchema.safeParse({
        project_id: PROJECT,
        nodes: [{ ...root, children: [{ ...child, parent_id: ID, children: [] }] }]
      }).success
    ).toBe(false);
    expect(
      OutlineTreeResponseSchema.safeParse({
        project_id: PROJECT,
        nodes: [{ ...root, children: [{ ...child, project_id: ID, children: [] }] }]
      }).success
    ).toBe(false);
    expect(
      OutlineTreeResponseSchema.safeParse({ ...tree, nodes: [...tree.nodes, tree.nodes[0]] }).success
    ).toBe(false);
    expect(
      OutlineTreeNodeResourceSchema.safeParse({
        ...root,
        children: [{ ...child, parent_id: ID, children: [] }]
      }).success
    ).toBe(false);
    expect(
      OutlineTreeNodeResourceSchema.safeParse({
        ...root,
        children: [{ ...child, id: ROOT, children: [] }]
      }).success
    ).toBe(false);
  });

  it("完整读取深树，并对循环输入返回校验失败而不是栈溢出", () => {
    const idAt = (index: number): string => `00000000-0000-7000-8000-${index.toString(16).padStart(12, "0")}`;
    let next: unknown;
    for (let index = 2_499; index >= 0; index -= 1) {
      next = {
        ...root,
        id: idAt(index + 1),
        parent_id: index === 0 ? null : idAt(index),
        children: next === undefined ? [] : [next]
      };
    }
    expect(OutlineTreeResponseSchema.safeParse({ project_id: PROJECT, nodes: [next] }).success).toBe(true);

    const cyclic: { children: unknown[] } = { ...root, children: [] };
    cyclic.children.push(cyclic);
    expect(OutlineTreeNodeResourceSchema.safeParse(cyclic).success).toBe(false);
  });

  it("递归响应保留 metadata 特殊键并校验同级顺序，UUID 大小写不改变归属", () => {
    const rootId = "aaaaaaaa-aaaa-7aaa-8aaa-aaaaaaaaaaaa";
    const childId = "bbbbbbbb-bbbb-7bbb-8bbb-bbbbbbbbbbbb";
    const special = { ["__proto__"]: { sentinel: 1 } };
    const response = {
      project_id: PROJECT,
      nodes: [
        {
          ...root,
          id: rootId,
          metadata: special,
          children: [{ ...child, id: childId, parent_id: rootId.toUpperCase(), children: [] }]
        }
      ]
    };
    const parsed = OutlineTreeResponseSchema.parse(response);
    expect(Object.hasOwn(parsed.nodes[0]?.metadata ?? {}, "__proto__")).toBe(true);
    expect(parsed.nodes[0]?.metadata["__proto__"]).toEqual({ sentinel: 1 });
    expect(
      OutlineTreeResponseSchema.safeParse({
        project_id: PROJECT,
        nodes: [
          { ...root, order_index: 1, children: [] },
          { ...root, id: CHILD, order_index: 0, children: [] }
        ]
      }).success
    ).toBe(false);
  });

  it("固定 Outline 错误码状态以及 current 只属于 revision conflict", () => {
    const envelope = { params: { outline_id: ROOT }, request_id: ID, trace_id: ID };
    expect(ERROR_HTTP_STATUS["outline.has_children"]).toBe(409);
    expect(ERROR_HTTP_STATUS["outline.not_found"]).toBe(404);
    expect(ERROR_HTTP_STATUS["outline.order_conflict"]).toBe(409);
    expect(ERROR_HTTP_STATUS["outline.revision_conflict"]).toBe(409);
    expect(
      OutlineErrorResponseSchema.safeParse({ ...envelope, error_code: "outline.has_children" }).success
    ).toBe(true);
    expect(
      OutlineErrorResponseSchema.safeParse({
        ...envelope,
        error_code: "outline.revision_conflict",
        current: root
      }).success
    ).toBe(true);
    expect(
      OutlineErrorResponseSchema.safeParse({ ...envelope, error_code: "outline.revision_conflict" }).success
    ).toBe(false);
    expect(
      OutlineErrorResponseSchema.safeParse({ ...envelope, error_code: "outline.has_children", current: root })
        .success
    ).toBe(false);
    expect(
      OutlineErrorResponseSchema.safeParse({
        ...envelope,
        error_code: "outline.revision_conflict",
        current: { ...root, children: [] }
      }).success
    ).toBe(false);
    expect(
      OutlineErrorResponseSchema.safeParse({
        ...envelope,
        error_code: "outline.revision_conflict",
        current: { ...root, id: CHILD }
      }).success
    ).toBe(false);
    expect(OutlineErrorResponseSchema.safeParse({ ...envelope, error_code: "rule.not_found" }).success).toBe(
      false
    );
    expect(
      OutlineErrorResponseSchema.safeParse({ ...envelope, error_code: "outline.not_found", details: {} })
        .success
    ).toBe(false);
  });
});
