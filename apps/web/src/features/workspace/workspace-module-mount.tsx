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
  outline: "安排故事的开场、转折和结局。",
  rules: "写下每章的情节、叙述方式和结尾。",
  chapters: "写正文、查看审核意见，或找回以前的版本。"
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
      <h2 className={styles["title"]} id={`workspace-${module}-title`}>
        {item.label}
      </h2>
      <p className={styles["description"]}>{MODULE_DESCRIPTIONS[module]}</p>
    </section>
  );
}
