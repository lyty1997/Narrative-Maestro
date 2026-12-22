// @vitest-environment jsdom

/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：验证 Projects Hub 页面装配、保守列表状态与精确成功项目导航。
 */

import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { createElement } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { ProjectResource } from "@narrative-maestro/shared";

import { ApiError } from "../../apps/web/src/api/client.ts";
import { parseIdempotencyKey } from "../../apps/web/src/api/idempotency.ts";
import type { ProjectListItem } from "../../apps/web/src/features/projects/api.ts";
import {
  ProjectCreateNavigation,
  ProjectsHubView,
  type ProjectsHubListState
} from "../../apps/web/src/features/projects/projects-hub.tsx";
import {
  DEFAULT_PROJECT_CREATE_FORM,
  type ProjectCreateController,
  type ProjectCreateState
} from "../../apps/web/src/features/projects/use-project-create.ts";

const REQUEST_ID = "018f0000-0000-7000-8000-000000000031";
const TRACE_ID = "018f0000-0000-7000-8000-000000000032";
const PROJECT_ID = "018f0000-0000-7000-8000-000000000033";
const CREATE_KEY = parseIdempotencyKey("project.create:018f0000-0000-7000-8000-000000000035");
const SESSION_TIME_ZONE = "Asia/Shanghai";

function project(
  id: string = PROJECT_ID,
  title = "长夜将明",
  status: ProjectListItem["status"] = "INSPIRATION",
  updatedAt = "2026-09-01T08:30:00.000Z"
): ProjectListItem {
  return {
    id,
    title,
    status,
    updated_at: updatedAt
  };
}

function projectResource(overrides: Partial<ProjectResource> = {}): Readonly<ProjectResource> {
  return {
    id: PROJECT_ID,
    title: "长夜将明",
    template_id: "xuanhuan",
    status: "INSPIRATION",
    guidance_level: "balanced",
    auto_advance: false,
    git_repo_ready: true,
    model_preferences: {},
    style_config: {},
    monthly_cost_limit_microunits: 30_000_000,
    currency: "CNY",
    created_at: "2026-09-01T08:30:00.000Z",
    updated_at: "2026-09-01T08:30:00.000Z",
    ...overrides
  };
}

function createController(state: ProjectCreateState): ProjectCreateController {
  return {
    state,
    setTitle: vi.fn(),
    setTemplateId: vi.fn(),
    setGuidanceLevel: vi.fn(),
    setAutoAdvance: vi.fn(),
    submit: vi.fn(() => Promise.resolve(undefined)),
    continueCreate: vi.fn(() => Promise.resolve(undefined))
  };
}

function editingController(): ProjectCreateController {
  return createController({
    kind: "editing",
    form: DEFAULT_PROJECT_CREATE_FORM,
    error: null,
    knownFailure: null
  });
}

function listState(overrides: Partial<ProjectsHubListState> = {}): ProjectsHubListState {
  return {
    projects: [],
    error: null,
    isPending: false,
    isError: false,
    isRefetching: false,
    isFetchingNextPage: false,
    isFetchNextPageError: false,
    hasNextPage: false,
    retry: vi.fn(() => Promise.resolve()),
    loadMore: vi.fn(() => Promise.resolve()),
    ...overrides
  };
}

afterEach(() => {
  cleanup();
});

describe("ProjectsHubView", () => {
  it("初始加载时保留四字段创建入口，且不暴露 M1 范围外控件", () => {
    render(
      createElement(ProjectsHubView, {
        createController: editingController(),
        list: listState({ isPending: true }),
        timeZone: SESSION_TIME_ZONE
      })
    );

    expect(screen.getByRole("heading", { name: "作品" })).toBeVisible();
    expect(screen.getByText("正在加载作品")).toBeVisible();
    expect(screen.getByRole("form", { name: "创建作品" })).toBeVisible();
    expect(screen.queryByLabelText(/成本|模型|风格|状态筛选/iu)).not.toBeInTheDocument();
    expect(screen.queryByText(/删除项目|恢复项目|Settings/iu)).not.toBeInTheDocument();
  });

  it("空态动作把焦点交给创建面板，而不伪造项目行", async () => {
    const user = userEvent.setup();
    render(
      createElement(ProjectsHubView, {
        createController: editingController(),
        list: listState(),
        timeZone: SESSION_TIME_ZONE
      })
    );

    expect(screen.getByText("从第一个故事开始")).toBeVisible();
    expect(screen.queryByRole("list", { name: "作品列表" })).not.toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "开始创建" }));
    expect(screen.getByRole("region", { name: "新建作品" })).toHaveFocus();
  });

  it("初始列表失败展示安全错误并允许显式重试，创建入口仍可用", async () => {
    const user = userEvent.setup();
    const retry = vi.fn(() => Promise.resolve());
    const error = new ApiError({
      errorCode: "system.dependency_unavailable",
      params: {},
      httpStatus: 503,
      requestId: REQUEST_ID,
      traceId: TRACE_ID
    });
    render(
      createElement(ProjectsHubView, {
        accountAction: createElement("button", { type: "button" }, "退出登录"),
        createController: editingController(),
        list: listState({ error, isError: true, retry }),
        timeZone: SESSION_TIME_ZONE
      })
    );

    const alert = screen.getByRole("alert");
    expect(alert).toHaveTextContent("服务暂时不可用");
    expect(alert).not.toHaveTextContent("system.dependency_unavailable");
    expect(alert).toHaveTextContent("018f0000…0031");
    expect(screen.getByRole("form", { name: "创建作品" })).toBeVisible();
    expect(screen.getByRole("button", { name: "退出登录" })).toBeVisible();

    await user.click(screen.getByRole("button", { name: "重新加载" }));
    expect(retry).toHaveBeenCalledTimes(1);
  });

  it("渲染权威项目状态与精确 ID 链接，并只提供固定 cursor 的加载更多动作", async () => {
    const user = userEvent.setup();
    const loadMore = vi.fn(() => Promise.resolve());
    const secondProjectId = "018f0000-0000-7000-8000-000000000034";
    render(
      createElement(ProjectsHubView, {
        createController: editingController(),
        list: listState({
          projects: [project(), project(secondProjectId, "旧城新雨", "WRITING")],
          hasNextPage: true,
          loadMore
        }),
        timeZone: SESSION_TIME_ZONE
      })
    );

    expect(screen.getByText("已显示 2 本")).toBeVisible();
    expect(screen.getByText("灵感构思")).toBeVisible();
    expect(screen.getByText("章节创作")).toBeVisible();
    expect(screen.getByRole("link", { name: "打开作品：长夜将明" })).toHaveAttribute(
      "href",
      `/projects/${PROJECT_ID}/inspiration`
    );
    expect(screen.getByRole("link", { name: "打开作品：旧城新雨" })).toHaveAttribute(
      "href",
      `/projects/${secondProjectId}/inspiration`
    );
    expect(screen.getAllByText("更新于 2026.09.01")).toHaveLength(2);

    await user.click(screen.getByRole("button", { name: "加载更多" }));
    expect(loadMore).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("button", { name: /删除|恢复/iu })).not.toBeInTheDocument();
  });

  it("把不同 offset 的同一 instant 按会话 IANA timezone 投影，并保留原始 dateTime", () => {
    const sameInstantInUtc = "2026-08-31T16:30:00.000Z";
    const sameInstantWithOffset = "2026-09-01T00:30:00.000+08:00";
    const secondProjectId = "018f0000-0000-7000-8000-000000000034";
    const projects = [
      project(PROJECT_ID, "UTC 表示", "INSPIRATION", sameInstantInUtc),
      project(secondProjectId, "Offset 表示", "WRITING", sameInstantWithOffset)
    ];
    const view = render(
      createElement(ProjectsHubView, {
        createController: editingController(),
        list: listState({ projects }),
        timeZone: "Asia/Shanghai"
      })
    );

    expect(screen.getAllByText("更新于 2026.09.01")).toHaveLength(2);
    expect(
      within(screen.getByRole("link", { name: "打开作品：UTC 表示" })).getByText("更新于 2026.09.01")
    ).toHaveAttribute("dateTime", sameInstantInUtc);

    view.rerender(
      createElement(ProjectsHubView, {
        createController: editingController(),
        list: listState({ projects }),
        timeZone: "America/New_York"
      })
    );
    expect(screen.getAllByText("更新于 2026.08.31")).toHaveLength(2);

    view.rerender(
      createElement(ProjectsHubView, {
        createController: editingController(),
        list: listState({ projects }),
        timeZone: "invalid/session-timezone"
      })
    );
    expect(screen.getAllByText("更新于 2026.09.01")).toHaveLength(2);
  });

  it("下一页失败保留已加载项目，并把重试交还同一个 loadMore owner", async () => {
    const user = userEvent.setup();
    const loadMore = vi.fn(() => Promise.resolve());
    render(
      createElement(ProjectsHubView, {
        createController: editingController(),
        list: listState({
          projects: [project()],
          error: new Error("private backend detail"),
          isError: true,
          isFetchNextPageError: true,
          hasNextPage: true,
          loadMore
        }),
        timeZone: SESSION_TIME_ZONE
      })
    );

    expect(screen.getByRole("link", { name: "打开作品：长夜将明" })).toBeVisible();
    expect(screen.getByRole("alert")).toHaveTextContent("暂时无法完成操作，请稍后再试");
    expect(screen.getByRole("alert")).not.toHaveTextContent("private backend detail");
    expect(screen.queryByRole("button", { name: "加载更多" })).not.toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "重试加载更多" }));
    expect(loadMore).toHaveBeenCalledTimes(1);
  });
});

describe("Project create success navigation", () => {
  it("只有 exact succeeded 才导航一次，列表刷新失败也使用响应 project ID", async () => {
    const navigate = vi.fn<(path: string) => void>();
    const editing = editingController();
    const view = render(
      createElement(ProjectCreateNavigation, {
        controller: editing,
        navigate
      })
    );
    expect(navigate).not.toHaveBeenCalled();

    const succeeded = createController({
      kind: "succeeded",
      form: DEFAULT_PROJECT_CREATE_FORM,
      operation: {
        body: {
          title: "与列表中的同名项目无关",
          template_id: "xuanhuan",
          guidance_level: "balanced",
          auto_advance: false
        },
        identity: {
          idempotencyKey: CREATE_KEY,
          traceId: TRACE_ID
        }
      },
      project: projectResource(),
      refreshError: new Error("refresh failed")
    });
    view.rerender(createElement(ProjectCreateNavigation, { controller: succeeded, navigate }));

    await waitFor(() => {
      expect(navigate).toHaveBeenCalledExactlyOnceWith(`/projects/${PROJECT_ID}/inspiration`);
    });
    view.rerender(createElement(ProjectCreateNavigation, { controller: succeeded, navigate }));
    expect(navigate).toHaveBeenCalledTimes(1);
  });
});
