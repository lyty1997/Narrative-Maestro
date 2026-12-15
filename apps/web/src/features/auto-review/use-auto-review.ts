/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：把章节槽位的已校验状态绑定到当前请求的只读观察周期。
 */

import { useQueryClient } from "@tanstack/react-query";
import { useLayoutEffect, useState } from "react";
import type { ChapterDetailSlotProps } from "../chapters/chapter-detail.tsx";
import { observeAutoReview, observedRequest, type AutoReviewProgress } from "./polling.ts";
import { toAutoReviewState, type AutoReviewState } from "./state.ts";

interface AutoReviewView {
  readonly state: AutoReviewState;
  readonly progress: AutoReviewProgress | null;
  readonly refresh: (() => void) | undefined;
}

export function useAutoReview({ projectId, chapter, interactive }: ChapterDetailSlotProps): AutoReviewView {
  const client = useQueryClient();
  const chapterId = chapter.id.toLowerCase();
  const state = toAutoReviewState({ projectId, chapterId }, chapter);
  const requestId = observedRequest(state);
  const [progress, setProgress] = useState<AutoReviewProgress | null>(null);
  const [refresh, setRefresh] = useState<() => void>();

  // 刷新期间基座暂时冻结槽位。同一请求的阶段或可交互性变化不能延长窗口。
  useLayoutEffect(() => {
    setProgress(null);
    setRefresh(undefined);
    if (!requestId) return;
    const observation = observeAutoReview(client, { projectId, chapterId }, requestId, setProgress);
    setRefresh(() => observation.refresh);
    return observation.dispose;
  }, [client, projectId, chapterId, requestId]);

  return {
    state,
    progress: requestId ? progress : null,
    refresh: interactive && requestId && progress?.phase === "refresh_paused" ? refresh : undefined
  };
}
