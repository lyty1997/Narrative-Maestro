/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：以章节、请求和会话为边界，串行观察可见页面的自动审核状态。
 */

import type { QueryClient } from "@tanstack/react-query";
import { operationTimeRemaining } from "../../api/operation-utils.ts";
import { isInterruptedQuery, withQueryReadTimeout } from "../../api/query-cache.ts";
import { qk } from "../../api/query-keys.ts";
import { subscribeSessionQueryClientRetirement } from "../../api/session-query-client.ts";
import { observeChapterMetadata } from "../chapters/chapter-observation.ts";
import {
  isTemporaryChapterReadFailure,
  readCurrentChapterDetail,
  readFreshChapterDetail,
  type ChapterRoute
} from "../chapters/use-chapter-detail.ts";
import { toAutoReviewState, type AutoReviewState } from "./state.ts";

const WINDOW_MS = 5 * 60_000;
const STEPS_MS = [1000, 2000, 4000, 8000] as const;
type PageVisibility = Pick<Document, "hidden" | "addEventListener" | "removeEventListener">;

export interface AutoReviewProgress {
  readonly phase: "loading" | "active" | "error" | "hidden" | "refresh_paused";
  readonly error?: unknown;
}
export interface AutoReviewObservation {
  readonly refresh: () => void;
  readonly dispose: () => void;
}

export function observedRequest(state: AutoReviewState): string | undefined {
  switch (state.kind) {
    case "running":
    case "retrying":
    case "queued":
      return state.requestId;
    case "failed":
    case "invalid":
    case "legacy_unresolved":
    case "hidden":
      return undefined;
  }
}

/** 每次挂载只观察同一 request。新的请求由新的布局接管，不能沿用旧的截止、定时器或刷新权限。 */
export function observeAutoReview(
  client: QueryClient,
  route: ChapterRoute,
  requestId: string,
  notify: (progress: AutoReviewProgress) => void,
  page: PageVisibility = document
): AutoReviewObservation {
  const cache = client.getQueryCache();
  const query = cache.find({ queryKey: qk.chapter(route.chapterId, false), exact: true });
  const belongs = (value: unknown) => observedRequest(toAutoReviewState(route, value)) === requestId;
  if (!query || !belongs(readCurrentChapterDetail(client, route, false)))
    return { refresh: () => undefined, dispose: () => undefined };
  const remaining = operationTimeRemaining(WINDOW_MS);
  let round = 0;
  let hidden = page.hidden;
  let paused = false;
  let disposed = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let reading: AbortController | undefined;
  let error: unknown;

  function cancel(): void {
    clearTimeout(timer);
    const old = reading;
    reading = undefined;
    old?.abort();
  }
  function dispose(): void {
    if (disposed) return;
    disposed = true;
    page.removeEventListener("visibilitychange", visibility);
    stopCache();
    stopHandoff();
    stopSession();
    cancel();
  }

  function pause(): void {
    paused = true;
    cancel();
    notify({ phase: "refresh_paused", error });
  }

  function schedule(): void {
    if (disposed || hidden) return;
    if (paused || remaining() <= 0) {
      pause();
      return;
    }
    const delay = STEPS_MS[round++] ?? 15_000;
    timer = setTimeout(tick, Math.min(delay, remaining()));
    notify(error === undefined ? { phase: "active" } : { phase: "error", error });
  }

  async function read(attempt: AbortController): Promise<void> {
    try {
      // 跨截止补读和手工刷新都没有剩余轮询窗口，单独限时且不重开轮询。
      if (paused)
        await withQueryReadTimeout(attempt.signal, (signal) =>
          readFreshChapterDetail(client, route, false, signal, "once")
        );
      else await readFreshChapterDetail(client, route, false, attempt.signal);
    } catch (cause) {
      if (reading !== attempt) return;
      // 其它读取方可接手同一个 query。取消后的回滚值不是结果，换请求或确定失败由缓存订阅立即收口。
      if (isTemporaryChapterReadFailure(cause)) error = cause;
      else if (!isInterruptedQuery(cause)) {
        dispose();
        return;
      }
    }
    if (reading !== attempt) return;
    reading = undefined;
    clearTimeout(timer);
    schedule();
  }

  function tick(): void {
    if (disposed || hidden || reading) return;
    clearTimeout(timer);
    if (!paused && remaining() <= 0) {
      pause();
      return;
    }
    // 详情基座或其它动作已先发起同一读取时，沿用其缓存提交，不能取消它再读一次。
    if (query?.state.fetchStatus !== "idle") {
      schedule();
      return;
    }
    const attempt = new AbortController();
    reading = attempt;
    error = undefined;
    if (!paused) timer = setTimeout(pause, remaining());
    notify({ phase: "loading" });
    if (reading === attempt) void read(attempt);
  }

  function visibility(): void {
    if (disposed || page.hidden === hidden) return;
    hidden = page.hidden;
    if (hidden) {
      cancel();
      notify({ phase: "hidden" });
      return;
    }
    if (paused) {
      pause();
      return;
    }
    // 隐藏时跨过截止只补一次；此前已经暂停的请求不因反复切 tab 而重开窗口。
    paused = remaining() <= 0;
    tick();
  }

  const stopHandoff = observeChapterMetadata(
    query,
    (chapter) => toAutoReviewState(route, chapter).kind === "hidden"
  );
  const stopCache = cache.subscribe((event) => {
    if (disposed || event.query !== query) return;
    if (event.type === "removed") dispose();
    if (event.type !== "updated") return;
    const action = event.action;
    // 在缓存发布时结束旧 epoch，不能等到 React 渲染；它可能合并多次更新。
    if (action.type === "success") {
      if (action.manual || !belongs(action.data)) dispose();
      else if (error !== undefined) {
        // 用户也可从章节基座重读。同一请求的新数据消除旧错误，不重置定时器或暂停状态。
        error = undefined;
        if (!hidden) notify({ phase: paused ? "refresh_paused" : "active" });
      }
    }
    if (action.type === "error" && !isTemporaryChapterReadFailure(action.error)) dispose();
  });
  const stopSession = subscribeSessionQueryClientRetirement(client, dispose);
  page.addEventListener("visibilitychange", visibility);
  if (hidden) notify({ phase: "hidden" });
  else tick();
  return {
    dispose,
    refresh: () => {
      if (paused) tick();
    }
  };
}
