// @vitest-environment jsdom

/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：验证通用页面状态与冲突组件的 DOM、显式动作和畸形输入 fail-closed 行为。
 */

import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { createElement } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { ApiError } from "../../apps/web/src/api/client.ts";
import { AppEmptyState } from "../../apps/web/src/ui/app-empty-state.tsx";
import { AppErrorState } from "../../apps/web/src/ui/app-error-state.tsx";
import { AppState } from "../../apps/web/src/ui/app-state.tsx";
import type {
  AppEmptyStateModel,
  AppErrorStateModel,
  AppStateModel
} from "../../apps/web/src/ui/app-state-model.ts";
import { ConflictDialog, type ConflictDialogModel } from "../../apps/web/src/ui/conflict-dialog.tsx";

const REQUEST_ID = "018f0000-0000-7000-8000-000000000191";
const TRACE_ID = "018f0000-0000-7000-8000-000000000192";

afterEach(() => {
  cleanup();
});

describe("AppState", () => {
  it("渲染稳定 loading 骨架且不出现动作", () => {
    const view = render(
      createElement(AppState, {
        model: {
          kind: "loading",
          title: "正在读取章节",
          description: "正在同步服务端状态，请稍候。",
          skeletonRows: 3
        }
      })
    );

    expect(screen.getByRole("status")).toHaveTextContent("正在读取章节");
    expect(view.container.querySelectorAll("[aria-busy='true'] span")).toHaveLength(3);
    expect(screen.queryAllByRole("button")).toHaveLength(0);
  });

  it("empty 只执行调用方显式传入的下一步", () => {
    const onCreate = vi.fn();
    render(
      createElement(AppState, {
        model: {
          kind: "empty",
          title: "还没有章节",
          description: "创建第一章后即可开始创作。",
          actions: [
            {
              kind: "action",
              id: "create-chapter",
              label: "创建章节",
              intent: "primary",
              onSelect: onCreate
            }
          ]
        }
      })
    );

    expect(screen.getAllByRole("button")).toHaveLength(1);
    fireEvent.click(screen.getByRole("button", { name: "创建章节" }));
    expect(onCreate).toHaveBeenCalledTimes(1);
  });

  it("error 展示常量文案、错误码与真实短编号", () => {
    render(
      createElement(AppState, {
        model: {
          kind: "error",
          title: "章节读取失败",
          error: new ApiError({
            errorCode: "chapter.not_found",
            params: {},
            httpStatus: 404,
            requestId: REQUEST_ID,
            traceId: TRACE_ID
          }),
          actions: []
        }
      })
    );

    const alert = screen.getByRole("alert");
    expect(alert).toHaveTextContent("章节不存在或已不可访问。");
    expect(alert).toHaveTextContent("chapter.not_found");
    expect(alert).toHaveTextContent("018f0000…0191");
    expect(alert).toHaveTextContent("018f0000…0192");
    expect(screen.queryAllByRole("button")).toHaveLength(0);
  });

  it("unauthorized 与 not-found 保持纯展示，动作仍需显式提供", () => {
    const view = render(
      createElement(AppState, {
        model: {
          kind: "unauthorized",
          title: "登录状态已失效",
          description: "请重新登录后继续。",
          actions: []
        }
      })
    );
    expect(screen.getByRole("status")).toHaveTextContent("需要登录");
    expect(screen.queryAllByRole("button")).toHaveLength(0);

    view.rerender(
      createElement(AppState, {
        model: {
          kind: "not_found",
          title: "找不到该项目",
          description: "项目可能已删除或不可访问。",
          actions: []
        }
      })
    );
    expect(screen.getByRole("status")).toHaveTextContent("未找到内容");
    expect(screen.queryAllByRole("button")).toHaveLength(0);
  });

  it("unknown kind 与畸形 action 都降为无按钮安全错误态", () => {
    const unauthorizedWrite = vi.fn();
    const malformedInputs: readonly unknown[] = [
      {
        kind: "future_state",
        title: "未来状态",
        description: "不得按 empty 处理",
        actions: [
          {
            kind: "action",
            id: "write",
            label: "覆盖",
            intent: "danger",
            onSelect: unauthorizedWrite
          }
        ]
      },
      {
        kind: "empty",
        title: "畸形动作",
        description: "callback 不是函数",
        actions: [
          {
            kind: "action",
            id: "write",
            label: "写入",
            intent: "primary",
            onSelect: "not-a-function"
          }
        ]
      }
    ];

    for (const input of malformedInputs) {
      const view = render(
        createElement(AppState, {
          model: input as AppStateModel
        })
      );
      expect(screen.getByRole("alert")).toHaveTextContent("暂时无法显示当前状态");
      expect(screen.queryAllByRole("button")).toHaveLength(0);
      view.unmount();
    }
    expect(unauthorizedWrite).not.toHaveBeenCalled();
  });

  it("单独导入的底层组件也校验 props，不能绕过 AppState 总入口", () => {
    const malformedEmpty: unknown = {
      kind: "empty",
      title: "畸形空态",
      description: "不得渲染动作",
      actions: [{ kind: "action", id: "write", label: "写入", intent: "primary" }]
    };
    const wrongKind: unknown = {
      kind: "loading",
      title: "伪装错误态",
      description: "不得按 loading 展示",
      skeletonRows: 2
    };

    const first = render(createElement(AppEmptyState, { model: malformedEmpty as AppEmptyStateModel }));
    expect(screen.getByRole("alert")).toHaveTextContent("暂时无法显示当前状态");
    expect(screen.queryAllByRole("button")).toHaveLength(0);
    first.unmount();

    render(createElement(AppErrorState, { model: wrongKind as AppErrorStateModel }));
    expect(screen.getByRole("alert")).toHaveTextContent("暂时无法显示当前状态");
    expect(screen.queryAllByRole("button")).toHaveLength(0);
  });
});

describe("ConflictDialog", () => {
  const baseModel: ConflictDialogModel = {
    kind: "conflict",
    title: "草稿已在其他位置更新",
    description: "请比较服务端版本与当前本地快照。",
    serverSnapshot: {
      kind: "text",
      label: "服务端版本",
      content: "服务端第二版"
    },
    localSnapshot: {
      kind: "text",
      label: "本地版本",
      content: "本地尚未保存的内容"
    }
  };

  it("缺少 actions 时只读展示两份快照，不默认生成覆盖、重试或合并", () => {
    render(createElement(ConflictDialog, { model: baseModel }));

    const dialog = screen.getByRole("dialog");
    expect(dialog).toHaveTextContent("服务端第二版");
    expect(dialog).toHaveTextContent("本地尚未保存的内容");
    expect(dialog).toHaveTextContent("当前为只读视图");
    expect(screen.queryAllByRole("button")).toHaveLength(0);
  });

  it("只渲染并执行调用方显式传入的动作", () => {
    const onLoadServer = vi.fn();
    render(
      createElement(ConflictDialog, {
        model: {
          ...baseModel,
          actions: [
            {
              kind: "action",
              id: "load-server",
              label: "加载服务端版本",
              intent: "secondary",
              onSelect: onLoadServer
            }
          ]
        }
      })
    );

    expect(screen.getAllByRole("button")).toHaveLength(1);
    fireEvent.click(screen.getByRole("button", { name: "加载服务端版本" }));
    expect(onLoadServer).toHaveBeenCalledTimes(1);
  });

  it("畸形 action 或 snapshot 均关闭全部动作", () => {
    const malformedAction: unknown = {
      ...baseModel,
      actions: [
        {
          kind: "action",
          id: "overwrite",
          label: "覆盖",
          intent: "danger",
          onSelect: "not-a-function"
        }
      ]
    };
    const malformedSnapshot: unknown = {
      ...baseModel,
      localSnapshot: { kind: "future_snapshot", label: "未知" },
      actions: [
        {
          kind: "action",
          id: "overwrite",
          label: "覆盖",
          intent: "danger",
          onSelect: vi.fn()
        }
      ]
    };

    const first = render(createElement(ConflictDialog, { model: malformedAction as ConflictDialogModel }));
    expect(screen.getByRole("dialog")).toHaveAttribute("data-integrity", "fallback");
    expect(screen.queryAllByRole("button")).toHaveLength(0);
    first.unmount();

    render(createElement(ConflictDialog, { model: malformedSnapshot as ConflictDialogModel }));
    expect(screen.getByRole("dialog")).toHaveTextContent("无法安全读取冲突详情");
    expect(screen.queryAllByRole("button")).toHaveLength(0);
  });
});
