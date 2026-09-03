/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：注册 Rules 工作台入口，并把规则读写留给对应 Workbench 任务装配。
 */

import * as React from "react";

import { WorkspaceModuleMount } from "../../../../src/features/workspace/workspace-module-mount.tsx";

export default function RulesWorkspacePage(): React.ReactElement {
  return <WorkspaceModuleMount module="rules" />;
}
