"use client";

/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：将服务端权威大纲树按原有层次与顺序投影为无状态列表。
 */

import type { OutlineTreeNodeResource } from "@narrative-maestro/shared";
import * as React from "react";

export interface OutlineTreeProps {
  readonly nodes: readonly OutlineTreeNodeResource[];
  readonly renderNode: (node: OutlineTreeNodeResource) => React.ReactNode;
}

interface ProjectedNode {
  readonly node: OutlineTreeNodeResource;
  readonly level: number;
  readonly position: number;
  readonly setSize: number;
}

const MAX_VISUAL_INDENT = 8;

export function projectOutlineNodes(nodes: readonly OutlineTreeNodeResource[]): readonly ProjectedNode[] {
  const projected: ProjectedNode[] = [];
  const pending: ProjectedNode[] = [];
  const pushGroup = (group: readonly OutlineTreeNodeResource[], level: number): void => {
    for (let index = group.length - 1; index >= 0; index -= 1) {
      const node = group[index];
      if (node !== undefined) pending.push({ node, level, position: index + 1, setSize: group.length });
    }
  };
  pushGroup(nodes, 1);
  while (pending.length > 0) {
    const item = pending.pop();
    if (item === undefined) break;
    projected.push(item);
    pushGroup(item.node.children, item.level + 1);
  }
  return projected;
}

export function OutlineTree({ nodes, renderNode }: OutlineTreeProps): React.ReactElement {
  return (
    <ul>
      {projectOutlineNodes(nodes).map(({ node, level, position, setSize }) => (
        // 深树以平面 DOM 表达层级，避免嵌套 DOM/组件随深度耗尽栈；真实层级和同级位置由 ARIA 保留。
        // 限制视觉缩进，避免极深节点被挤出窄视口。
        <li
          key={node.id}
          aria-level={level}
          aria-posinset={position}
          aria-setsize={setSize}
          data-outline-depth={level}
          style={{ paddingInlineStart: `${Math.min(level - 1, MAX_VISUAL_INDENT)}em` }}
        >
          {level > MAX_VISUAL_INDENT + 1 ? <span aria-hidden="true">第 {level} 层 · </span> : null}
          {renderNode(node)}
        </li>
      ))}
    </ul>
  );
}
