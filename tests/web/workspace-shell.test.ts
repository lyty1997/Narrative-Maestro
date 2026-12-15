// @vitest-environment jsdom

/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：验证 WorkspaceShell 的 URL/阶段分层、固定导航与 Project 准入失败状态。
 */

import { readFileSync } from "node:fs";

import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { createElement } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { ProjectStatusSchema, type ProjectResource } from "@narrative-maestro/shared";

import { ApiError } from "../../apps/web/src/api/client.ts";
import { useWorkspaceActivityStatus } from "../../apps/web/src/features/workspace/activity-context.tsx";
import { useWorkspaceProject } from "../../apps/web/src/features/workspace/project-context.tsx";
import {
  WORKSPACE_MODULES,
  WORKSPACE_NAV_ITEMS,
  canonicalizeWorkspaceProjectId,
  projectInspirationPath,
  workspaceModuleFromPathname,
  workspaceModulePath,
  workspaceProjectPath
} from "../../apps/web/src/features/workspace/routes.ts";
import {
  WorkspaceProjectBoundary,
  WorkspaceShellView,
  type WorkspaceProjectQuerySnapshot
} from "../../apps/web/src/features/workspace/workspace-shell.tsx";

const REQUEST_ID = "018f0000-0000-7000-8000-000000000321";
const TRACE_ID = "018f0000-0000-7000-8000-000000000322";
const PROJECT_ID = "018f0000-0000-7000-8000-000000000323";
const OTHER_PROJECT_ID = "018f0000-0000-7000-8000-000000000324";
const CHAPTER_ID = "018f0000-0000-7000-8000-000000000325";

function projectResource(overrides: Partial<ProjectResource> = {}): Readonly<ProjectResource> {
  return {
    id: PROJECT_ID,
    title: "长夜将明",
    template_id: "xuanhuan",
    status: "OUTLINE",
    guidance_level: "balanced",
    auto_advance: false,
    git_repo_ready: true,
    model_preferences: {},
    style_config: {},
    monthly_cost_limit_microunits: 30_000_000,
    currency: "CNY",
    created_at: "2026-09-01T00:00:00.000Z",
    updated_at: "2026-09-02T00:00:00.000Z",
    ...overrides
  };
}

function apiError(errorCode: "project.not_found" | "auth.session_expired", httpStatus: 404 | 401): ApiError {
  return new ApiError({
    errorCode,
    params: {},
    httpStatus,
    requestId: REQUEST_ID,
    traceId: TRACE_ID
  });
}

function querySnapshot(
  overrides: Partial<WorkspaceProjectQuerySnapshot> = {}
): WorkspaceProjectQuerySnapshot {
  return {
    project: projectResource(),
    error: null,
    isPending: false,
    isError: false,
    isSuccess: true,
    refetch: () => Promise.resolve(),
    ...overrides
  };
}

function ProjectContextProbe(): React.ReactElement {
  const project = useWorkspaceProject();
  return createElement(
    "p",
    { "data-testid": "project-context" },
    `${project.id}:${project.title}:${project.status}`
  );
}

function ActivityStatusProbe({
  generationStatus,
  recentSaveStatus
}: Readonly<{ generationStatus: string; recentSaveStatus: string }>): React.ReactElement {
  useWorkspaceActivityStatus({ generationStatus, recentSaveStatus });
  return createElement("p", {}, "业务状态发布者");
}

afterEach(() => {
  cleanup();
});

describe("Workspace route allowlist", () => {
  it("统一 canonical UUID/path builder，四项导航不包含隐藏入口", () => {
    const uppercaseProjectId = PROJECT_ID.toUpperCase();
    expect(canonicalizeWorkspaceProjectId(uppercaseProjectId)).toBe(PROJECT_ID);
    expect(canonicalizeWorkspaceProjectId("not-a-uuid")).toBeNull();
    expect(workspaceProjectPath(uppercaseProjectId)).toBe(`/projects/${PROJECT_ID}`);
    expect(projectInspirationPath(uppercaseProjectId)).toBe(`/projects/${PROJECT_ID}/inspiration`);
    expect(WORKSPACE_NAV_ITEMS.map((item) => item.module)).toEqual([
      "inspiration",
      "outline",
      "rules",
      "chapters"
    ]);
    expect(WORKSPACE_NAV_ITEMS.map((item) => item.technicalLabel)).toEqual([
      "INSPIRATION",
      "OUTLINE",
      "RULES",
      "WRITING"
    ]);
    expect(JSON.stringify(WORKSPACE_NAV_ITEMS)).not.toMatch(
      /settings|knowledge.graph|import.analysis|stylist/iu
    );

    const forgedModules = WORKSPACE_MODULES as unknown as string[];
    expect(() => forgedModules.push("settings")).toThrow(TypeError);
    expect(workspaceModuleFromPathname(`/projects/${PROJECT_ID}/settings`, PROJECT_ID)).toBeNull();
  });

  it("active 只认当前 Project 的精确模块，Chapters 只接受 index 或单个 UUID detail", () => {
    const cases = [
      [`/projects/${PROJECT_ID}/inspiration`, "inspiration"],
      [`/projects/${PROJECT_ID}/outline`, "outline"],
      [`/projects/${PROJECT_ID}/rules`, "rules"],
      [`/projects/${PROJECT_ID}/chapters`, "chapters"],
      [`/projects/${PROJECT_ID}/chapters/${CHAPTER_ID}`, "chapters"],
      [`/projects/${PROJECT_ID.toUpperCase()}/rules`, "rules"],
      [`/projects/${OTHER_PROJECT_ID}/rules`, null],
      [`/projects/${PROJECT_ID}/chapters/not-a-uuid`, null],
      [`/projects/${PROJECT_ID}/chapters/${CHAPTER_ID}/extra`, null],
      [`/projects/${PROJECT_ID}/rules/extra`, null],
      [`/projects/${PROJECT_ID}/chapters-x`, null],
      [`/projects/${PROJECT_ID}/settings`, null],
      [`/projects/${PROJECT_ID}/knowledge-graph`, null],
      [`/projects/${PROJECT_ID}/import-analysis`, null],
      [`/projects/${PROJECT_ID}/stylist`, null]
    ] as const;

    cases.forEach(([pathname, expected]) => {
      expect(workspaceModuleFromPathname(pathname, PROJECT_ID)).toBe(expected);
    });
    expect(() => workspaceModulePath(PROJECT_ID, "settings" as never)).toThrow(
      expect.objectContaining({ reason: "unknown_workspace_module" })
    );
  });
});

describe("WorkspaceShellView", () => {
  it("OUTLINE + Rules 只高亮 URL 模块，顶部阶段仍来自 API，并渲染固定活动插槽", async () => {
    const user = userEvent.setup();
    const onToggleSidebar = vi.fn();
    const view = render(
      createElement(WorkspaceShellView, {
        project: projectResource(),
        pathname: `/projects/${PROJECT_ID}/rules`,
        sidebarCollapsed: false,
        onToggleSidebar,
        recentSaveStatus: "刚刚保存",
        generationStatus: "未在生成",
        accountAction: createElement("button", { type: "button" }, "账户动作"),
        children: createElement("section", { "data-testid": "business-slot" }, "规则业务插槽")
      })
    );

    expect(screen.getByRole("heading", { name: "长夜将明" })).toBeVisible();
    expect(screen.getByText("作品阶段").nextElementSibling).toHaveTextContent("大纲规划");
    expect(screen.getByText("大纲规划", { selector: "strong[data-project-status='OUTLINE']" })).toBeVisible();
    const navigation = screen.getByRole("navigation", { name: "创作模块" });
    const links = within(navigation).getAllByRole("link");
    expect(links).toHaveLength(4);
    expect(within(navigation).getByText("安排每章写什么")).toBeVisible();
    expect(screen.getByText(/AI 回复、起草和审核使用示例/u)).toBeVisible();
    expect(screen.queryByText(/项目上下文已锁定|当前模块 · RULES/u)).toBeNull();
    expect(within(navigation).getByRole("link", { name: "创作规则" })).toHaveAttribute(
      "aria-current",
      "page"
    );
    expect(
      within(navigation)
        .getAllByRole("link")
        .filter((link) => link.hasAttribute("aria-current"))
    ).toHaveLength(1);
    expect(screen.getByText("刚刚保存")).toBeVisible();
    expect(screen.getByText("未在生成")).toBeVisible();
    expect(screen.getByTestId("business-slot")).toBeVisible();
    expect(screen.queryByText(/settings|knowledge graph|import analysis|stylist/iu)).not.toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "收起工作台导航" }));
    expect(onToggleSidebar).toHaveBeenCalledTimes(1);

    view.rerender(
      createElement(WorkspaceShellView, {
        project: projectResource(),
        pathname: `/projects/${PROJECT_ID}/rules`,
        sidebarCollapsed: true,
        onToggleSidebar,
        children: createElement("section", {}, "规则业务插槽")
      })
    );
    expect(screen.getByRole("link", { name: "创作规则" })).toHaveAttribute("aria-current", "page");
    expect(screen.getByRole("button", { name: "展开工作台导航" })).toHaveAttribute("aria-expanded", "false");
  });

  it("8 种服务端 status 都不改变四项 href；pathname 变化只改变唯一 active", () => {
    const view = render(
      createElement(WorkspaceShellView, {
        project: projectResource({ status: "OUTLINE" }),
        pathname: `/projects/${PROJECT_ID}/chapters/${CHAPTER_ID}`,
        sidebarCollapsed: false,
        onToggleSidebar: () => undefined,
        children: createElement("p", {}, "章节插槽")
      })
    );
    const expectedHrefs = WORKSPACE_NAV_ITEMS.map((item) => workspaceModulePath(PROJECT_ID, item.module));

    ProjectStatusSchema.options.forEach((status) => {
      view.rerender(
        createElement(WorkspaceShellView, {
          project: projectResource({ status }),
          pathname: `/projects/${PROJECT_ID}/chapters/${CHAPTER_ID}`,
          sidebarCollapsed: false,
          onToggleSidebar: () => undefined,
          children: createElement("p", {}, "章节插槽")
        })
      );
      const navigation = screen.getByRole("navigation", { name: "创作模块" });
      expect(
        within(navigation)
          .getAllByRole("link")
          .map((link) => link.getAttribute("href"))
      ).toEqual(expectedHrefs);
      expect(within(navigation).getByRole("link", { name: "章节创作" })).toHaveAttribute(
        "aria-current",
        "page"
      );
      expect(screen.getByText("作品阶段").nextElementSibling).toHaveAttribute("data-project-status", status);
    });

    view.rerender(
      createElement(WorkspaceShellView, {
        project: projectResource({ status: "RULES" }),
        pathname: `/projects/${PROJECT_ID}/inspiration`,
        sidebarCollapsed: false,
        onToggleSidebar: () => undefined,
        children: createElement("p", {}, "灵感插槽")
      })
    );
    expect(screen.getByRole("link", { name: "灵感构思" })).toHaveAttribute("aria-current", "page");
    expect(screen.getByText("作品阶段").nextElementSibling).toHaveAttribute("data-project-status", "RULES");
  });

  it("unsupported pathname 保留固定导航但不挂业务 child", () => {
    render(
      createElement(WorkspaceShellView, {
        project: projectResource(),
        pathname: `/projects/${PROJECT_ID}/settings`,
        sidebarCollapsed: false,
        onToggleSidebar: () => undefined,
        children: createElement("button", {}, "不得挂载的设置动作")
      })
    );

    expect(screen.getByText("找不到该工作台入口")).toBeVisible();
    expect(screen.queryByRole("button", { name: "不得挂载的设置动作" })).not.toBeInTheDocument();
    expect(screen.getAllByRole("link").some((link) => /settings/iu.test(link.textContent))).toBe(false);
  });

  it("业务 child 可发布活动状态，切 route 后立即隐藏旧注册且不改 Project status", async () => {
    const view = render(
      createElement(WorkspaceShellView, {
        project: projectResource({ status: "OUTLINE" }),
        pathname: `/projects/${PROJECT_ID}/rules`,
        sidebarCollapsed: false,
        onToggleSidebar: () => undefined,
        children: createElement(ActivityStatusProbe, {
          recentSaveStatus: "规则已保存",
          generationStatus: "规则页未生成"
        })
      })
    );

    await waitFor(() => {
      expect(screen.getByText("规则已保存")).toBeVisible();
      expect(screen.getByText("规则页未生成")).toBeVisible();
    });
    expect(screen.getByText("作品阶段").nextElementSibling).toHaveAttribute("data-project-status", "OUTLINE");

    view.rerender(
      createElement(WorkspaceShellView, {
        project: projectResource({ status: "OUTLINE" }),
        pathname: `/projects/${PROJECT_ID}/outline`,
        sidebarCollapsed: false,
        onToggleSidebar: () => undefined,
        children: createElement("p", {}, "大纲业务插槽")
      })
    );
    expect(screen.queryByText("规则已保存")).not.toBeInTheDocument();
    expect(screen.queryByText("规则页未生成")).not.toBeInTheDocument();
    expect(screen.getAllByText("—")).toHaveLength(2);
  });
});

describe("WorkspaceProjectBoundary", () => {
  const baseProps = {
    projectId: PROJECT_ID,
    pathname: `/projects/${PROJECT_ID}/rules`,
    sidebarCollapsed: false,
    onToggleSidebar: () => undefined,
    onBackToProjects: () => undefined,
    accountAction: createElement("button", { type: "button" }, "账户动作"),
    children: createElement(ProjectContextProbe)
  } as const;

  it("loading 保留惰性工作台 frame，但不发布 Project context、导航动作或业务 child", () => {
    const view = render(
      createElement(WorkspaceProjectBoundary, {
        ...baseProps,
        sidebarCollapsed: true,
        query: querySnapshot({ project: null, isPending: true, isSuccess: false })
      })
    );

    const loadingShell = view.container.querySelector('[data-workspace-shell-state="loading"]');
    if (!(loadingShell instanceof HTMLElement)) throw new Error("loading Workspace frame 未渲染");
    const loadingSidebar = loadingShell.querySelector("aside");
    const loadingTopbar = loadingShell.querySelector("header");
    const loadingMain = loadingShell.querySelector("main");
    expect(loadingShell).toHaveAttribute("aria-busy", "true");
    expect(loadingShell).toHaveAttribute("data-sidebar-collapsed", "true");
    expect(loadingSidebar).not.toBeNull();
    expect(loadingTopbar).not.toBeNull();
    expect(loadingShell.querySelector("dl")).not.toBeNull();
    expect(loadingMain).not.toBeNull();
    expect(loadingShell.querySelector('[data-workspace-loading-slot="account-action"]')).not.toBeNull();
    expect(loadingShell.querySelectorAll("a, button")).toHaveLength(0);
    expect(screen.getByText("正在打开项目工作台")).toBeVisible();
    expect(screen.queryByTestId("project-context")).not.toBeInTheDocument();

    view.rerender(
      createElement(WorkspaceProjectBoundary, {
        ...baseProps,
        sidebarCollapsed: true,
        query: querySnapshot()
      })
    );
    const readyShell = view.container.querySelector('[data-workspace-shell-state="ready"]');
    expect(readyShell).toBe(loadingShell);
    expect(readyShell?.querySelector("aside")).toBe(loadingSidebar);
    expect(readyShell?.querySelector("header")).toBe(loadingTopbar);
    expect(readyShell?.querySelector("main")).toBe(loadingMain);
    expect(screen.getByRole("navigation", { name: "创作模块" })).toBeVisible();
    expect(screen.getByRole("button", { name: "账户动作" })).toBeVisible();
    expect(screen.getByTestId("project-context")).toBeVisible();
  });

  it("404/401/error 都 fail closed，不挂 nav 或 child", async () => {
    const user = userEvent.setup();
    const back = vi.fn();
    const refetch = vi.fn(() => Promise.resolve());
    const view = render(
      createElement(WorkspaceProjectBoundary, {
        ...baseProps,
        onBackToProjects: back,
        query: querySnapshot({
          project: null,
          error: apiError("project.not_found", 404),
          isError: true,
          isSuccess: false
        })
      })
    );
    expect(screen.getByText("找不到该项目")).toBeVisible();
    await user.click(screen.getByRole("button", { name: "返回项目列表" }));
    expect(back).toHaveBeenCalledTimes(1);
    expect(screen.queryByTestId("project-context")).not.toBeInTheDocument();

    view.rerender(
      createElement(WorkspaceProjectBoundary, {
        ...baseProps,
        query: querySnapshot({
          project: null,
          error: apiError("auth.session_expired", 401),
          isError: true,
          isSuccess: false
        })
      })
    );
    expect(screen.getByText("登录状态已失效")).toBeVisible();
    expect(screen.queryAllByRole("button")).toHaveLength(0);

    view.rerender(
      createElement(WorkspaceProjectBoundary, {
        ...baseProps,
        query: querySnapshot({
          error: new Error("private detail"),
          isError: true,
          isSuccess: false,
          refetch
        })
      })
    );
    expect(screen.getByRole("alert")).not.toHaveTextContent("private detail");
    expect(screen.queryByTestId("project-context")).not.toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "重新加载" }));
    expect(refetch).toHaveBeenCalledTimes(1);
  });

  it("只有 exact success 发布 Project context；错 ID 即使标 success 也关闭 child", () => {
    const view = render(
      createElement(WorkspaceProjectBoundary, {
        ...baseProps,
        query: querySnapshot()
      })
    );
    expect(screen.getByTestId("project-context")).toHaveTextContent(`${PROJECT_ID}:长夜将明:OUTLINE`);

    view.rerender(
      createElement(WorkspaceProjectBoundary, {
        ...baseProps,
        query: querySnapshot({ project: projectResource({ id: OTHER_PROJECT_ID }) })
      })
    );
    expect(screen.getByText("项目工作台身份异常")).toBeVisible();
    expect(screen.queryByTestId("project-context")).not.toBeInTheDocument();
    expect(screen.queryByRole("navigation", { name: "创作模块" })).not.toBeInTheDocument();
  });
});

describe("Workspace shell layout CSS", () => {
  it("sticky sidebar 把短视口的纵向滚动交给可收缩导航区", () => {
    const source = readFileSync("apps/web/src/features/workspace/workspace-shell.module.css", "utf8");
    const navigationRule = /\.moduleNavigation\s*\{(?<body>[^}]*)\}/u.exec(source)?.groups?.["body"];
    expect(navigationRule).toBeDefined();
    expect(navigationRule).toMatch(/\bmin-height:\s*0\s*;/u);
    expect(navigationRule).toMatch(/\boverflow-x:\s*hidden\s*;/u);
    expect(navigationRule).toMatch(/\boverflow-y:\s*auto\s*;/u);
  });

  it("主内容区为 loading 与短业务 child 保留相同的响应式高度下界", () => {
    const source = readFileSync("apps/web/src/features/workspace/workspace-shell.module.css", "utf8");
    const mountSource = readFileSync(
      "apps/web/src/features/workspace/workspace-module-mount.module.css",
      "utf8"
    );
    const mainRules = [...source.matchAll(/^\s*\.mainContent\s*\{(?<body>[^}]*)\}/gmu)].map(
      (match) => match.groups?.["body"] ?? ""
    );
    const mountRules = [...mountSource.matchAll(/^\s*\.mount\s*\{(?<body>[^}]*)\}/gmu)].map(
      (match) => match.groups?.["body"] ?? ""
    );
    const desktopRule = mainRules.find((rule) => /\bmin-width:\s*0\s*;/u.test(rule));
    const mobileRule = mainRules.find((rule) => /\bmin-height:\s*16rem\s*;/u.test(rule));
    expect(desktopRule).toMatch(/\bmin-height:\s*22rem\s*;/u);
    expect(mobileRule).toBeDefined();
    expect(mountRules.some((rule) => /\bmin-height:\s*22rem\s*;/u.test(rule))).toBe(true);
    expect(mountRules.some((rule) => /\bmin-height:\s*16rem\s*;/u.test(rule))).toBe(true);
  });
});
