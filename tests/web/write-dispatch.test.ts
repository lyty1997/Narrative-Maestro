// @vitest-environment jsdom

/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：经真实请求客户端验证预备读取失败不会触发业务写入的对账或重放。
 */

import { QueryClientProvider } from "@tanstack/react-query";
import { act, renderHook } from "@testing-library/react";
import { createElement, type PropsWithChildren } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { disposeDefaultAuthEpochCoordinator } from "../../apps/web/src/api/browser-auth-epoch-platform.ts";
import { createAppQueryClient } from "../../apps/web/src/api/query-policy.ts";
import { useProjectCreate } from "../../apps/web/src/features/projects/use-project-create.ts";
import {
  createOutlineCreateController,
  emptyOutlineCreateForm
} from "../../apps/web/src/features/outline/create-controller.ts";
import { createOutlineDeleteController } from "../../apps/web/src/features/outline/delete-controller.ts";
import { createOutlinePatchController } from "../../apps/web/src/features/outline/patch-controller.ts";
import { createRulePatchController } from "../../apps/web/src/features/rules/patch-controller.ts";

const project = "018f0000-0000-7000-8000-000000000401";
const node = {
  id: "018f0000-0000-7000-8000-000000000402",
  project_id: project,
  parent_id: null,
  order_index: 0,
  node_type: "act",
  title: "旧标题",
  body: "旧正文",
  metadata: {},
  revision: 1
} as const;

let client: ReturnType<typeof createAppQueryClient>;
beforeEach(() => {
  client = createAppQueryClient("browser");
  Object.defineProperty(window.navigator, "locks", {
    configurable: true,
    value: {
      request: (_name: string, _options: LockOptions, operation: () => Promise<unknown>) => operation()
    }
  });
  vi.stubGlobal(
    "fetch",
    vi.fn(() => Promise.resolve(new Response("offline", { status: 503 })))
  );
});
afterEach(async () => {
  client.clear();
  await disposeDefaultAuthEpochCoordinator();
  vi.unstubAllGlobals();
  window.localStorage.clear();
});

function expectOnlyPreflight(): void {
  expect(fetch).toHaveBeenCalledWith("/api/auth/csrf", expect.anything());
  expect(fetch).toHaveBeenCalledOnce();
}

it("首次 CSRF 读取失败后项目仍可编辑", async () => {
  const view = renderHook(() => useProjectCreate(), {
    wrapper: ({ children }: PropsWithChildren) => createElement(QueryClientProvider, { client }, children)
  });
  act(() => {
    view.result.current.setTitle("测试项目");
  });
  await act(async () => {
    await view.result.current.submit();
  });
  expectOnlyPreflight();
  expect(view.result.current.state.kind).toBe("failed");
});

it("首次 CSRF 读取失败后大纲创建不交接未知写入", async () => {
  const owner = createOutlineCreateController(project, client);
  try {
    owner.setForm({ ...emptyOutlineCreateForm(), title: "根" });
    await owner.submit();
    expectOnlyPreflight();
    expect(owner.getSnapshot().kind).toBe("editing");
    expect(owner.getHandoff()?.kind).not.toBe("settlement_pending");
  } finally {
    owner.dispose();
  }
});

it("首次 CSRF 读取失败后大纲删除不触发对账", async () => {
  const owner = createOutlineDeleteController(project, node.id, client);
  try {
    await owner.confirm({ ...node, children: [] });
    expectOnlyPreflight();
    expect(owner.getSnapshot().kind).toBe("ready");
  } finally {
    owner.dispose();
  }
});

it("首次 CSRF 读取失败后大纲修改保留草稿，无需对账", async () => {
  const owner = createOutlinePatchController(project, node, client);
  try {
    const state = owner.getSnapshot();
    if (state.kind !== "editing") throw new Error("期望编辑态");
    const form = { ...state.form, title: "新标题" };
    owner.setForm(form);
    await owner.submit();
    expectOnlyPreflight();
    expect(owner.getSnapshot()).toMatchObject({ kind: "editing", form });
  } finally {
    owner.dispose();
  }
});

it("首次 CSRF 读取失败后规则修改保留草稿，无需对账", async () => {
  const rule = {
    id: "018f0000-0000-7000-8000-000000000403",
    project_id: project,
    volume_id: "018f0000-0000-7000-8000-000000000404",
    chapter_number: 2,
    detailed_outline: "细纲",
    writing_constraints: {},
    hook_design: {},
    revision: 1
  };
  const owner = createRulePatchController(project, rule, client);
  try {
    const state = owner.getSnapshot();
    if (state.kind !== "editing") throw new Error("期望编辑态");
    const form = { ...state.form, detailed_outline: "新细纲" };
    owner.setForm(form);
    await owner.submit();
    expectOnlyPreflight();
    expect(owner.getSnapshot()).toMatchObject({ kind: "editing", form });
  } finally {
    owner.dispose();
  }
});
