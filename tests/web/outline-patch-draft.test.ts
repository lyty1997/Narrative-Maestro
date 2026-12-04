/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：验证大纲 PATCH 的 dirty 字段、JSON 语义与历史 metadata 快照。
 */

import type { OutlineNodeResource } from "@narrative-maestro/shared";
import { describe, expect, it } from "vitest";

import {
  OutlinePatchInputError,
  outlinePatchBodyFromForm,
  outlinePatchFormFromNode,
  snapshotOutlineNode
} from "../../apps/web/src/features/outline/patch-draft.ts";

const PROJECT = "018f0000-0000-7000-8000-000000000601";
const NODE = "018f0000-0000-7000-8000-000000000602";

function resource(metadata: Record<string, unknown> = { a: 1, b: 2 }): OutlineNodeResource {
  return {
    id: NODE,
    project_id: PROJECT,
    parent_id: null,
    order_index: 3,
    node_type: "act",
    title: "旧标题",
    body: "旧正文",
    metadata,
    revision: 4
  };
}

describe("Outline PATCH dirty 表单", () => {
  it("只提交实际变化的允许字段，语义等价 metadata 和数字不会变成 dirty", () => {
    const node = snapshotOutlineNode(resource());
    const original = outlinePatchFormFromNode(node);
    expect(outlinePatchBodyFromForm(node, original, original)).toEqual({ revision: 4 });
    expect(
      outlinePatchBodyFromForm(node, original, {
        ...original,
        title: " 新标题 ",
        body: "新正文",
        order_index: "04",
        metadata: '{"b":2,"a":1}'
      })
    ).toEqual({ revision: 4, title: "新标题", body: "新正文", order_index: 4 });
    expect(
      outlinePatchBodyFromForm(node, original, { ...original, order_index: "03", metadata: '{"b":2,"a":1}' })
    ).toEqual({ revision: 4 });
    expect(outlinePatchBodyFromForm(node, original, { ...original, metadata: '{"a":3}' })).toEqual({
      revision: 4,
      metadata: { a: 3 }
    });
  });

  it.each(["{", "[]", "null", '"text"'])("metadata %s 非 object 时 fail loud", (metadata) => {
    const node = snapshotOutlineNode(resource());
    const original = outlinePatchFormFromNode(node);
    expect(() => outlinePatchBodyFromForm(node, original, { ...original, metadata })).toThrow(
      OutlinePatchInputError
    );
  });

  it("历史 12000 层 metadata 在仅改标题时不递归溢出或被带入 PATCH", () => {
    let value: unknown = "底部";
    for (let index = 0; index < 12000; index += 1) value = { child: value };
    const raw = resource({ value });
    const node = snapshotOutlineNode(raw);
    const original = outlinePatchFormFromNode(node);
    expect(outlinePatchBodyFromForm(node, original, { ...original, title: "新标题" })).toEqual({
      revision: 4,
      title: "新标题"
    });
    expect(Object.isFrozen(node.metadata)).toBe(true);
    expect(Object.isFrozen(raw.metadata)).toBe(false);
  });

  it("metadata 的 __proto__ 自有键按内容比较并在实际修改时保留", () => {
    const metadata = JSON.parse('{"__proto__":{"x":1},"normal":2}') as Record<string, unknown>;
    const node = snapshotOutlineNode(resource(metadata));
    const original = outlinePatchFormFromNode(node);
    expect(
      outlinePatchBodyFromForm(node, original, { ...original, metadata: '{"normal":2,"__proto__":{"x":1}}' })
    ).toEqual({ revision: 4 });
    const changed = outlinePatchBodyFromForm(node, original, {
      ...original,
      metadata: '{"__proto__":{"x":2},"normal":2}'
    });
    expect(Object.hasOwn(changed.metadata ?? {}, "__proto__")).toBe(true);
    expect(changed.metadata?.["__proto__"]).toEqual({ x: 2 });
  });
});
