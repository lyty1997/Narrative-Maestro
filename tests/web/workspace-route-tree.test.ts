/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：验证 Next Workspace 动态布局、默认服务端重定向与隐藏入口未注册边界。
 */

import { existsSync, globSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";

import { isValidElement } from "react";
import { describe, expect, it } from "vitest";

import ProjectWorkspaceLayout from "../../apps/web/app/projects/[projectId]/layout.tsx";
import ProjectWorkspaceIndex from "../../apps/web/app/projects/[projectId]/page.tsx";
import { ProjectBackups } from "../../apps/web/src/features/chapters/project-backups.tsx";
import { InspirationChat } from "../../apps/web/src/features/director/director-chat.tsx";
import {
  InspirationWorkspace,
  StageAdvanceAction,
  StageAdvanceWorkspace
} from "../../apps/web/src/features/director/stage-advance-view.tsx";
import { WorkspaceShell } from "../../apps/web/src/features/workspace/workspace-shell.tsx";

const PROJECT_ID = "018f0000-0000-7000-8000-000000000341";
const WORKSPACE_ROUTE_ROOT = "apps/web/app/projects/[projectId]";

async function captureThrown(operation: () => Promise<unknown>): Promise<unknown> {
  try {
    await operation();
  } catch (error: unknown) {
    return error;
  }
  throw new Error("预期 Next route interrupt，但 operation 正常完成");
}

function interruptDigest(error: unknown): string {
  if (typeof error !== "object" || error === null) return "";
  const digest: unknown = Reflect.get(error, "digest");
  return typeof digest === "string" ? digest : "";
}

describe("Next Workspace route boundary", () => {
  it("灵感入口把阶段动作放进真实对话的挂载位", () => {
    const view = InspirationWorkspace();
    if (
      !isValidElement<{
        stageSlot: (readiness: { hasSuccessfulPair: boolean; mainTurnPending: boolean }) => unknown;
      }>(view)
    ) {
      throw new Error("灵感入口未返回对话组件");
    }
    expect(view.type).toBe(InspirationChat);
    const slot = view.props.stageSlot({ hasSuccessfulPair: true, mainTurnPending: false });
    if (!isValidElement(slot)) throw new Error("缺少阶段动作挂载位");
    expect(slot.type).toBe(StageAdvanceAction);
  });

  it("layout await Promise params，uppercase UUID 只向 Shell 发布 lowercase canonical identity", async () => {
    const element = await ProjectWorkspaceLayout({
      children: "业务子页",
      params: Promise.resolve({ projectId: PROJECT_ID.toUpperCase() })
    });

    if (!isValidElement<{ projectId: string; children: unknown }>(element)) {
      throw new Error("Workspace layout 未返回合法 React element");
    }
    expect(element.type).toBe(StageAdvanceWorkspace);
    expect(element.props.projectId).toBe(PROJECT_ID);
    const shell = element.props.children;
    if (!isValidElement<{ projectId: string; children: unknown }>(shell)) throw new Error("缺少工作台 Shell");
    expect(shell.type).toBe(WorkspaceShell);
    expect(shell.props).toMatchObject({
      projectId: PROJECT_ID,
      children: [{ type: ProjectBackups, props: { projectId: PROJECT_ID } }, "业务子页"]
    });
  });

  it("非法 Project URL 在挂 Shell/query 前触发 Next notFound", async () => {
    const error = await captureThrown(() =>
      ProjectWorkspaceLayout({
        children: "不得挂载",
        params: Promise.resolve({ projectId: "not-a-uuid" })
      })
    );

    expect(interruptDigest(error)).toContain("NEXT_HTTP_ERROR_FALLBACK;404");
  });

  it("默认入口使用 307 server redirect 到 canonical Inspiration，不用 client effect", async () => {
    const error = await captureThrown(() =>
      ProjectWorkspaceIndex({ params: Promise.resolve({ projectId: PROJECT_ID.toUpperCase() }) })
    );
    const digest = interruptDigest(error);

    expect(digest).toContain("NEXT_REDIRECT");
    expect(digest).toContain(`/projects/${PROJECT_ID}/inspiration`);
    expect(digest).toContain("307");
    const source = readFileSync(`${WORKSPACE_ROUTE_ROOT}/page.tsx`, "utf8");
    expect(source).not.toMatch(/use client|useEffect|router\.(?:push|replace)/u);
  });

  it("只注册四个 Shell anchor，不注册隐藏目录或 catch-all", () => {
    const hiddenSegments = ["settings", "knowledge-graph", "import-analysis", "stylist"];
    hiddenSegments.forEach((segment) => {
      expect(existsSync(join(WORKSPACE_ROUTE_ROOT, segment))).toBe(false);
    });
    const routeEntries = readdirSync(WORKSPACE_ROUTE_ROOT, { withFileTypes: true });
    expect(routeEntries.filter((entry) => entry.isDirectory() && entry.name.startsWith("["))).toEqual([]);
    expect(
      routeEntries
        .filter((entry) => entry.isDirectory())
        .map((entry) => entry.name)
        .sort()
    ).toEqual(["chapters", "inspiration", "outline", "rules"]);
    expect(
      routeEntries
        .filter((entry) => entry.isFile())
        .map((entry) => entry.name)
        .sort()
    ).toEqual(["layout.tsx", "page.tsx"]);
  });
});

describe("Workspace source ownership", () => {
  it("Workspace 不直接 fetch、写 query cache 或接入业务 mutation owner", () => {
    const source = globSync("apps/web/src/features/workspace/*.{ts,tsx}")
      .map((file) => readFileSync(file, "utf8"))
      .join("\n");

    expect(source).not.toMatch(/\bfetch\s*\(/u);
    expect(source).not.toMatch(/setQueryData|setQueriesData|useMutation/u);
    expect(source).not.toMatch(/from\s+["'][^"']*\/idempotency(?:\.|["'])/u);
    expect(source).not.toMatch(/from\s+["'][^"']*\/(?:director|outline|rules|chapters)(?:\/|[."'])/u);
  });
});
