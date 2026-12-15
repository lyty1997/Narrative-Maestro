/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：把章节元数据的刷新归属和交接失效限定在当前查询，避免可见性触发重复读取。
 */

import type { ChapterResource } from "@narrative-maestro/shared";
import type { QueryClient } from "@tanstack/react-query";
import { qk } from "../../api/query-keys.ts";

type Handoff = (chapter: Readonly<ChapterResource>) => boolean;
const observations = new WeakMap<object, Set<Handoff>>();
const pendingBodies = new WeakMap<object, Set<symbol>>();

// Writer 成功终态的 5 分钟窗口已在重试。新挂载的观察者不能在同一拍再重试一次。
// 归属跟随当前的元数据查询，旧操作结束不能清掉接手者的重试资格。
export function scheduleChapterBody(client: QueryClient, chapterId: string): () => void {
  const entry = client.getQueryCache().find({ queryKey: qk.chapter(chapterId, false), exact: true });
  if (!entry) return () => undefined;
  const active = pendingBodies.get(entry) ?? new Set<symbol>();
  const token = Symbol();
  active.add(token);
  pendingBodies.set(entry, active);
  return () => {
    active.delete(token);
  };
}

export function canRetryChapterBody(client: QueryClient, chapterId: string): boolean {
  const entry = client.getQueryCache().find({ queryKey: qk.chapter(chapterId, false), exact: true });
  return !entry || !pendingBodies.get(entry)?.size;
}

/** 仅绑定已由详情验证过的查询对象。条目移除或会话切换后同名 key 不继承旧观察。 */
export function observeChapterMetadata(query: object, handoff: Handoff): () => void {
  const listeners = observations.get(query) ?? new Set<Handoff>();
  observations.set(query, listeners);
  listeners.add(handoff);
  return () => {
    listeners.delete(handoff);
    if (listeners.size === 0) observations.delete(query);
  };
}

export function allowAutomaticRefetch(query: object): boolean {
  return !observations.has(query);
}

/** 交接使用即将提交的本轮 GET 刷新元数据。不自动追读正文或重复发出元数据请求。 */
export async function invalidateOnChapterHandoff(
  client: QueryClient,
  query: object,
  next: Readonly<ChapterResource>,
  generation: number
): Promise<number> {
  const listeners = observations.get(query);
  if (!listeners || ![...listeners].some((handoff) => handoff(next))) return generation;
  const chapterId = next.id.toLowerCase();
  await Promise.all([
    // 先同步回滚正文重读，避免它在根失效后以旧代次提交错误，抹掉已验证的 Git 快照。
    client.cancelQueries({ queryKey: qk.chapter(chapterId, true), exact: true }),
    client.invalidateQueries({ queryKey: qk.chapterRoot(chapterId), refetchType: "none" }),
    client.invalidateQueries({
      queryKey: qk.chapters(next.project_id.toLowerCase()),
      exact: true,
      refetchType: "none"
    })
  ]);
  // 只允许本次根失效产生的一个增量。不得把同时发生的外部失效也当作本次读取。
  return generation + 1;
}
