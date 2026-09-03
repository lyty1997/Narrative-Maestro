/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：注册 Chapters 工作台入口，并把章节列表与创建留给对应 Index 任务装配。
 */

import * as React from "react";

import { WorkspaceModuleMount } from "../../../../src/features/workspace/workspace-module-mount.tsx";

export default function ChaptersWorkspacePage(): React.ReactElement {
  return <WorkspaceModuleMount module="chapters" />;
}
