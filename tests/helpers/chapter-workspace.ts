/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：在浏览器测试环境下装配真实章节路由、会话查询客户端和项目上下文。
 */

import { QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { createElement, StrictMode } from "react";
import { afterEach, beforeEach, vi } from "vitest";

import ChapterDetailPage from "../../apps/web/app/projects/[projectId]/chapters/[chapterId]/page.tsx";
import { disposeDefaultAuthEpochCoordinator } from "../../apps/web/src/api/browser-auth-epoch-platform.ts";
import { createAppQueryClient } from "../../apps/web/src/api/query-policy.ts";
import { WorkspaceActivityPublisherProvider } from "../../apps/web/src/features/workspace/activity-context.tsx";
import { WorkspaceProjectProvider } from "../../apps/web/src/features/workspace/project-context.tsx";
import { CHAPTER, PROJECT, OTHER, TASK } from "./writer-fixture.ts";
import { LeaveContext, LeaveGuard } from "../../apps/web/src/ui/leave-guard.tsx";
import { writerFetch } from "./writer-stream.ts";

const originalLocks = Object.getOwnPropertyDescriptor(window.navigator, "locks");
const clients = new Set<ReturnType<typeof createAppQueryClient>>();

// 编号只出现在按需展开的详情中，读屏名称应当能直接听懂。
export async function openVersionText(sha: string): Promise<void> {
  const list = within(await screen.findByRole("list", { name: "版本列表" }));
  const item = (await list.findByText(sha)).closest("li");
  if (!item) throw new Error("版本列表里没有对应的记录");
  const read = within(item).getByRole("button", { name: /^查看正文/u });
  if (read.getAttribute("aria-label")?.includes(sha)) throw new Error("读屏名称里仍有版本编号");
  fireEvent.click(read);
}

export function setupChapterBrowser(): void {
  beforeEach(() => {
    window.localStorage.clear();
    Object.defineProperty(window.navigator, "locks", {
      configurable: true,
      value: { request: (_name: string, _options: LockOptions, run: () => Promise<unknown>) => run() }
    });
  });
  afterEach(async () => {
    cleanup();
    for (const client of clients) client.clear();
    clients.clear();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.useRealTimers();
    await disposeDefaultAuthEpochCoordinator();
    window.localStorage.clear();
    if (originalLocks) Object.defineProperty(window.navigator, "locks", originalLocks);
    else Reflect.deleteProperty(window.navigator, "locks");
  });
}

export function pageReply(data: readonly unknown[], limit = 20): Response {
  return Response.json({
    data,
    page: { cursor: null, next_cursor: null, limit, has_more: false },
    meta: { request_id: OTHER, trace_id: TASK }
  });
}

export const workspaceProject = {
  id: PROJECT,
  title: "夜雨",
  template_id: "xuanhuan",
  status: "OUTLINE",
  guidance_level: "balanced",
  auto_advance: false,
  git_repo_ready: true,
  model_preferences: {},
  style_config: {},
  monthly_cost_limit_microunits: 30_000_000,
  currency: "CNY",
  created_at: "2026-09-01T10:00:00Z",
  updated_at: "2026-09-01T10:00:00Z"
} as const;

export async function mountChapterWorkspace(
  serve: Parameters<typeof writerFetch>[0],
  strict = false,
  status: "WRITING" | "OUTLINE" = "WRITING"
) {
  const guard = new LeaveGuard();
  const client = createAppQueryClient("browser");
  clients.add(client);
  const { requests, fetcher } = writerFetch(serve);
  vi.stubGlobal("fetch", fetcher);
  const publisher = { register: () => () => undefined };
  async function page(chapterId: string) {
    const view = await ChapterDetailPage({ params: Promise.resolve({ chapterId }) });
    const element = createElement(
      QueryClientProvider,
      { client },
      createElement(WorkspaceProjectProvider, {
        project: { ...workspaceProject, status },
        children: createElement(WorkspaceActivityPublisherProvider, {
          publisher,
          children: createElement(LeaveContext.Provider, { value: guard }, view)
        })
      })
    );
    return strict ? createElement(StrictMode, null, element) : element;
  }
  const rendered = render(await page(CHAPTER));
  return {
    client,
    requests,
    rendered,
    guard,
    navigate: async (chapterId: string) => {
      rendered.rerender(await page(chapterId));
    }
  };
}
