/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：为四个 M1 可见模块提供不含业务动作的 Shell-owned 页面挂载面。
 */

import * as React from "react";

import { WORKSPACE_NAV_ITEMS, type WorkspaceModule } from "./routes.ts";
import styles from "./workspace-module-mount.module.css";

const MODULE_DESCRIPTIONS = {
  inspiration: "围绕人物、冲突与故事方向展开灵感构思。",
  outline: "在稳定项目上下文中组织故事结构与关键节点。",
  rules: "维护章节细纲与创作约束，为正文生成建立边界。",
  chapters: "进入章节创作链，衔接生成、审核与版本管理。"
} as const satisfies Readonly<Record<WorkspaceModule, string>>;

export function WorkspaceModuleMount({ module }: Readonly<{ module: WorkspaceModule }>): React.ReactElement {
  const item = WORKSPACE_NAV_ITEMS.find((candidate) => candidate.module === module);
  if (item === undefined) throw new Error("WorkspaceModuleMount 收到未登记模块");

  return (
    <section
      className={styles["mount"]}
      data-workspace-module-mount={module}
      aria-labelledby={`workspace-${module}-title`}
    >
      <p className={styles["eyebrow"]}>{item.technicalLabel}</p>
      <h2 className={styles["title"]} id={`workspace-${module}-title`}>
        {item.label}
      </h2>
      <p className={styles["description"]}>{MODULE_DESCRIPTIONS[module]}</p>
    </section>
  );
}
