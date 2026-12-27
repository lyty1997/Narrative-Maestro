/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：在项目工作台的 Inspiration 入口挂载 Director 对话页面。
 */

import * as React from "react";

import { showLocalCli } from "../../../../src/server/local-cli.ts";
import { InspirationWorkspace } from "../../../../src/features/director/stage-advance-view.tsx";

export default function InspirationWorkspacePage(): React.ReactElement {
  return <InspirationWorkspace localCli={showLocalCli()} />;
}
