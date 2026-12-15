/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：按工作台路由和认证会话装配章节写入资源，由命令自行申请和归还。
 */

"use client";
import { useQueryClient } from "@tanstack/react-query";
import * as React from "react";
import { removeRevokedChapter } from "../../api/query-cache.ts";
import { AppStateFrame } from "../../ui/app-state-frame.tsx";
import { useAuthSession } from "../auth/provider.tsx";
import { useWorkspaceProject } from "../workspace/project-context.tsx";
import { MissingChapter } from "./chapter-detail.tsx";
import { ChapterWriting } from "./chapter-writing.ts";

const WritingContext = React.createContext<ChapterWriting | null>(null);

export function ChapterWritingProvider({
  chapterId,
  children
}: React.PropsWithChildren<{ readonly chapterId: string }>): React.ReactElement {
  const { state, registerMemoryConsumer } = useAuthSession();
  const session = state.kind === "authenticated" ? state.session : null;
  const client = useQueryClient();
  const projectId = useWorkspaceProject().id;
  const access = React.useMemo(
    () => new ChapterWriting(client, { chapterId, projectId }, session),
    [client, chapterId, projectId, session]
  );
  React.useLayoutEffect(() => registerMemoryConsumer(access), [access, registerMemoryConsumer]);
  const revoked = React.useSyncExternalStore(access.subscribe, access.revoked, access.revoked);
  React.useLayoutEffect(() => {
    if (!revoked) return access.observeAccess();
  }, [access, revoked]);
  React.useLayoutEffect(() => {
    // 先撤下整个章节。发布已经落库时，审核面板也可能在展示相同正文。
    if (revoked) removeRevokedChapter(client, chapterId);
  }, [client, chapterId, revoked]);
  if (revoked === "missing") return <MissingChapter />;
  if (revoked)
    return (
      <AppStateFrame
        eyebrow="章节详情"
        title="无法继续核实章节访问权限"
        description="已停止本章操作，最新修改可能未保存。请重新核对登录状态和访问权限。"
        tone="warning"
        role="alert"
        actions={[
          {
            kind: "action",
            id: "verify-chapter-access",
            label: "重新核对",
            intent: "primary",
            onSelect: () => {
              window.location.reload();
            }
          }
        ]}
      />
    );
  return <WritingContext.Provider value={access}>{children}</WritingContext.Provider>;
}

export function useChapterWriting(): ChapterWriting {
  const writing = React.useContext(WritingContext);
  if (!writing) throw new Error("章节操作缺少工作台上下文");
  return writing;
}
