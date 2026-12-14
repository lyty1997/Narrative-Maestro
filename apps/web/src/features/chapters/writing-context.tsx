/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：按工作台路由和认证会话装配章节写入资源，由命令自行申请和归还。
 */

"use client";
import * as React from "react";
import { useAuthSession } from "../auth/provider.tsx";
import { useWorkspaceProject } from "../workspace/project-context.tsx";
import { ChapterWriting } from "./chapter-writing.ts";

const WritingContext = React.createContext<ChapterWriting | null>(null);

export function ChapterWritingProvider({
  chapterId,
  children
}: React.PropsWithChildren<{ readonly chapterId: string }>): React.ReactElement {
  const { state } = useAuthSession();
  const session = state.kind === "authenticated" ? state.session : null;
  const projectId = useWorkspaceProject().id;
  const access = React.useMemo(
    () => new ChapterWriting({ chapterId, projectId }, session),
    [chapterId, projectId, session]
  );
  return <WritingContext.Provider value={access}>{children}</WritingContext.Provider>;
}

export function useChapterWriting(): ChapterWriting {
  const writing = React.useContext(WritingContext);
  if (!writing) throw new Error("章节操作缺少工作台上下文");
  return writing;
}
