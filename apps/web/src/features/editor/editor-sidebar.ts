/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：向创作意图侧栏提供当前正式报告、可撤销的编辑资格及待处理状态。
 */

import type { ChapterResource } from "@narrative-maestro/shared";
import type * as React from "react";

export interface EditorSidebarProps {
  readonly chapter: Readonly<ChapterResource>;
  readonly inputAllowed: boolean;
  readonly canInput: () => boolean;
  readonly writable: boolean;
  readonly signal: AbortSignal;
  readonly canWrite: () => boolean;
  readonly onPendingChange: (pending: boolean) => void;
}

export type EditorSidebar = React.ComponentType<EditorSidebarProps>;
