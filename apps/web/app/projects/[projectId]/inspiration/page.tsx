/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：注册 Inspiration 工作台入口，并把业务内容留给 Director 页面任务装配。
 */

import * as React from "react";

import { WorkspaceModuleMount } from "../../../../src/features/workspace/workspace-module-mount.tsx";

export default function InspirationWorkspacePage(): React.ReactElement {
  return <WorkspaceModuleMount module="inspiration" />;
}
