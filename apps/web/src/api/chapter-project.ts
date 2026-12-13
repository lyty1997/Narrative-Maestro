/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：按会话和项目记录章节、规则读取及创建确认的项目缺失，供页面与发送前复核共用。
 */

import { matchQuery, type Query, type QueryClient } from "@tanstack/react-query";

import { missingProjectError, type KnownApiErrorPresentation } from "./errors.ts";
import { qk } from "./query-keys.ts";
import { queryInvalidationGeneration } from "./query-policy.ts";
import {
  isRetiredSessionQueryClient,
  subscribeSessionQueryClientRetirement
} from "./session-query-client.ts";

interface ChapterProjectRead {
  readonly projectId: string;
  readonly generation: number;
  readonly verifiedChapterList: (() => boolean) | null;
}

interface ChapterProjects {
  readonly reads: WeakMap<object, ChapterProjectRead>;
  readonly missing: Map<string, KnownApiErrorPresentation>;
  readonly listeners: Set<() => void>;
}

const sessions = new WeakMap<QueryClient, ChapterProjects>();

function projectsFor(client: QueryClient): ChapterProjects {
  const current = sessions.get(client);
  if (current) return current;
  const projects: ChapterProjects = { reads: new WeakMap(), missing: new Map(), listeners: new Set() };
  sessions.set(client, projects);
  // 每个会话只订阅一次提交事件。渲染可能跳过中间错误，也可能再次看见上次的缓存错误。
  const cache = client.getQueryCache();
  const stop = cache.subscribe((event) => {
    if (event.type !== "updated") return;
    const { action, query } = event;
    if (action.type !== "error" && action.type !== "success") return;
    const read = projects.reads.get(query);
    if (
      !read ||
      cache.get(query.queryHash) !== query ||
      queryInvalidationGeneration(client, query) !== read.generation
    )
      return;
    if (action.type === "error") {
      if (query.state.error === action.error)
        reportMissingChapterProject(client, read.projectId, action.error);
    } else if (!action.manual && query.state.data === action.data && read.verifiedChapterList?.()) {
      if (projects.missing.delete(read.projectId)) {
        for (const listener of projects.listeners) listener();
      }
    }
  });
  subscribeSessionQueryClientRetirement(client, () => {
    stop();
    sessions.delete(client);
    projects.listeners.clear();
  });
  return projects;
}

export function chapterProjectMissing(
  client: QueryClient,
  projectId: string
): KnownApiErrorPresentation | null {
  return sessions.get(client)?.missing.get(projectId) ?? null;
}

export function subscribeChapterProjects(client: QueryClient, listener: () => void): () => void {
  const { listeners } = projectsFor(client);
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function reportMissingChapterProject(client: QueryClient, projectId: string, error: unknown): void {
  const evidence = missingProjectError(error);
  if (!evidence || isRetiredSessionQueryClient(client)) return;
  const projects = projectsFor(client);
  projects.missing.set(projectId, evidence);
  // 先关闭写入口，再同步推进两个查询的失效代次。之前启动的列表读不能解除本次缺失。
  void client.invalidateQueries({ queryKey: qk.chapters(projectId), exact: true, refetchType: "none" });
  void client.invalidateQueries({ queryKey: qk.rulesRoot(projectId), refetchType: "none" });
  for (const listener of projects.listeners) listener();
}

/** 只认本代次开始的读取。失效前启动的并行规则 GET 也不能在恢复后重新报告项目缺失。 */
export function trackChapterProjectRead(
  client: QueryClient,
  query: Query,
  generation: number,
  verified: () => boolean
): void {
  const projectId = query.queryKey[2];
  if (typeof projectId !== "string" || isRetiredSessionQueryClient(client)) return;
  const chapters = matchQuery({ queryKey: qk.chapters(projectId), exact: true }, query);
  if (!chapters && !matchQuery({ queryKey: qk.rulesRoot(projectId) }, query)) return;
  projectsFor(client).reads.set(query, {
    projectId,
    generation,
    verifiedChapterList: chapters ? verified : null
  });
}
