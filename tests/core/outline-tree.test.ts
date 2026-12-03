/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：验证大纲树的完整性、确定性排序和深层节点处理。
 */

import { describe, expect, it } from "vitest";

import { buildOutlineTree } from "@narrative-maestro/core";
import type { OutlineRecord } from "@narrative-maestro/core";

const projectId = "00000000-0000-7000-8000-000000000100";
const tenantId = "00000000-0000-7000-8000-000000000200";
const now = new Date("2026-01-01T00:00:00Z");
const id = (number: number): string => `00000000-0000-7000-8000-${number.toString(16).padStart(12, "0")}`;

function row(number: number, parent: number | null, orderIndex: number): OutlineRecord {
  return {
    id: id(number),
    tenantId,
    projectId,
    parentId: parent === null ? null : id(parent),
    orderIndex,
    nodeType: "act",
    title: `节点 ${number}`,
    body: "",
    metadata: {},
    revision: 1,
    deletedAt: null,
    createdAt: now,
    updatedAt: now
  };
}

describe("Outline 活动树", () => {
  it("空树合法；打乱输入后仍完整且逐层以 order/id 排序，不修改输入", () => {
    expect(buildOutlineTree(projectId, tenantId, []).nodes).toEqual([]);
    const rows = [row(4, 1, 2), row(3, 1, 1), row(2, null, 5), row(1, null, 1), row(5, 1, 1), row(6, 3, 0)];
    const before = rows.map((item) => item.id);
    const tree = buildOutlineTree(projectId, tenantId, rows);
    expect(tree.nodes.map((item) => item.record.id)).toEqual([id(1), id(2)]);
    expect(tree.nodes[0]?.children.map((item) => item.record.id)).toEqual([id(3), id(5), id(4)]);
    expect(tree.nodes[0]?.children[0]?.children.map((item) => item.record.id)).toEqual([id(6)]);
    expect(rows.map((item) => item.id)).toEqual(before);
    expect(buildOutlineTree(projectId, tenantId, [...rows].reverse())).toEqual(tree);
  });

  it.each([
    ["重复 ID", [row(1, null, 0), row(1, null, 1)]],
    ["缺少父节点", [row(1, 2, 0)]],
    ["自环", [row(1, 1, 0)]],
    ["不可达环及其后代", [row(1, null, 0), row(2, 3, 0), row(3, 2, 0), row(4, 2, 1)]],
    ["跨项目", [{ ...row(1, null, 0), projectId: id(99) }]],
    ["跨租户", [{ ...row(1, null, 0), tenantId: id(99) }]],
    ["软删行", [{ ...row(1, null, 0), deletedAt: now }]]
  ])("拒绝%s，不能返回部分成功", (_label, rows) => {
    expect(() => buildOutlineTree(projectId, tenantId, rows)).toThrow();
  });

  it("UUID 身份比较不受大小写影响", () => {
    const lower = "aaaaaaaa-aaaa-7aaa-8aaa-aaaaaaaaaaaa";
    const root = { ...row(1, null, 0), id: lower.toUpperCase() };
    const child = { ...row(2, null, 0), parentId: lower };
    expect(buildOutlineTree(projectId, tenantId, [child, root]).nodes[0]?.children[0]?.record.id).toBe(id(2));
    expect(() => buildOutlineTree(projectId, tenantId, [root, { ...root, id: lower }])).toThrow();
  });

  it("2,500 层合法树不依赖 JavaScript 调用栈", () => {
    const rows = Array.from({ length: 2500 }, (_, index) => row(index + 1, index === 0 ? null : index, 0));
    let node = buildOutlineTree(projectId, tenantId, rows).nodes[0];
    let count = 0;
    while (node !== undefined) {
      count += 1;
      node = node.children[0];
    }
    expect(count).toBe(2500);
  });
});
