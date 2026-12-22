// @vitest-environment jsdom

/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：验证通用页面状态与冲突组件的 DOM、显式动作和畸形输入 fail-closed 行为。
 */

import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { createElement, useState, type ReactNode } from "react";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";

import { ApiError } from "../../apps/web/src/api/client.ts";
import { AppEmptyState } from "../../apps/web/src/ui/app-empty-state.tsx";
import { AppErrorState } from "../../apps/web/src/ui/app-error-state.tsx";
import { AppState } from "../../apps/web/src/ui/app-state.tsx";
import type {
  AppEmptyStateModel,
  AppErrorStateModel,
  AppStateModel
} from "../../apps/web/src/ui/app-state-model.ts";
import { normalizeAppStateModel } from "../../apps/web/src/ui/app-state-model.ts";
import { ConflictDialog, type ConflictDialogModel } from "../../apps/web/src/ui/conflict-dialog.tsx";

const REQUEST_ID = "018f0000-0000-7000-8000-000000000191";
const TRACE_ID = "018f0000-0000-7000-8000-000000000192";

const originalShowModalDescriptor = Object.getOwnPropertyDescriptor(HTMLDialogElement.prototype, "showModal");
const originalCloseDescriptor = Object.getOwnPropertyDescriptor(HTMLDialogElement.prototype, "close");

beforeAll(() => {
  Object.defineProperty(HTMLDialogElement.prototype, "showModal", {
    configurable: true,
    value(this: HTMLDialogElement): void {
      this.setAttribute("open", "");
    }
  });
  Object.defineProperty(HTMLDialogElement.prototype, "close", {
    configurable: true,
    value(this: HTMLDialogElement): void {
      this.removeAttribute("open");
    }
  });
});

afterAll(() => {
  if (originalShowModalDescriptor === undefined) {
    Reflect.deleteProperty(HTMLDialogElement.prototype, "showModal");
  } else {
    Object.defineProperty(HTMLDialogElement.prototype, "showModal", originalShowModalDescriptor);
  }
  if (originalCloseDescriptor === undefined) {
    Reflect.deleteProperty(HTMLDialogElement.prototype, "close");
  } else {
    Object.defineProperty(HTMLDialogElement.prototype, "close", originalCloseDescriptor);
  }
});

afterEach(() => {
  cleanup();
});

describe("AppState", () => {
  it("渲染稳定 loading 骨架且不出现动作", () => {
    const view = render(
      createElement(AppState, {
        model: {
          kind: "loading",
          title: "正在加载章节",
          description: "正在同步服务端状态，请稍候。",
          skeletonRows: 3
        }
      })
    );

    expect(screen.getByRole("status")).toHaveTextContent("正在加载章节");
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

  it("error 只显示作者能读的文案，真实短编号按需展开", () => {
    render(
      createElement(AppState, {
        model: {
          kind: "error",
          title: "未能打开章节",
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
    expect(alert).not.toHaveTextContent("chapter.not_found");
    expect(alert.querySelector("details")).not.toHaveAttribute("open");
    expect(alert.querySelector("summary")).toHaveTextContent("查看问题编号");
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
          title: "找不到这本书",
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

  it("对 getter-backed 公共字段只读取一次并渲染已验证快照", () => {
    let titleReads = 0;
    const getterBackedModel = {
      kind: "empty",
      get title(): string {
        titleReads += 1;
        return titleReads === 1 ? "已验证标题" : "未验证的第二次读取";
      },
      description: "标题不能在校验后漂移。",
      actions: []
    };

    render(createElement(AppState, { model: getterBackedModel as AppStateModel }));

    expect(screen.getByRole("status")).toHaveTextContent("已验证标题");
    expect(screen.getByRole("status")).not.toHaveTextContent("未验证的第二次读取");
    expect(titleReads).toBe(1);
  });

  it("error 路径复用同一已验证 presentation，不再次读取原始跨 realm 错误", () => {
    let errorCodeReads = 0;
    const getterBackedError = {
      get errorCode(): "chapter.not_found" | "system.unknown" {
        errorCodeReads += 1;
        return errorCodeReads === 1 ? "chapter.not_found" : "system.unknown";
      },
      params: {},
      httpStatus: 404,
      requestId: REQUEST_ID,
      traceId: TRACE_ID
    };
    const rawModel: AppErrorStateModel = {
      kind: "error",
      title: "未能打开章节",
      error: getterBackedError,
      actions: []
    };

    render(createElement(AppState, { model: rawModel }));

    const alert = screen.getByRole("alert");
    expect(alert).toHaveTextContent("章节不存在或已不可访问。");
    expect(alert).not.toHaveTextContent("暂时无法完成操作，请稍后再试");
    expect(errorCodeReads).toBe(1);
  });

  it("页面状态 normalizer 对自己产生的快照幂等，公共 raw 入口仍拒绝伪造 presentation", () => {
    const normalized = normalizeAppStateModel({
      kind: "error",
      title: "未能打开章节",
      error: new ApiError({
        errorCode: "chapter.not_found",
        params: {},
        httpStatus: 404,
        requestId: REQUEST_ID,
        traceId: TRACE_ID
      }),
      actions: []
    });
    expect(normalizeAppStateModel(normalized)).toBe(normalized);
    expect(Object.isFrozen(normalized)).toBe(true);
    if (normalized.kind !== "error") throw new Error("测试模型必须归一化为 error");
    expect(Object.hasOwn(normalized, "error")).toBe(false);
    expect(Object.isFrozen(normalized.presentation)).toBe(true);
    expect(Object.isFrozen(normalized.presentation.references)).toBe(true);
    expect(Object.isFrozen(normalized.actions)).toBe(true);

    render(
      createElement(AppErrorState, {
        model: {
          kind: "error",
          title: "伪造展示",
          error: new Error("不得展示"),
          presentation: {
            kind: "api_error",
            errorCode: "chapter.not_found",
            message: "伪造的已验证文案",
            httpStatus: 404,
            references: []
          },
          actions: []
        } as unknown as AppErrorStateModel
      })
    );

    expect(screen.getByRole("alert")).toHaveTextContent("暂时无法完成操作，请稍后再试");
    expect(screen.getByRole("alert")).not.toHaveTextContent("伪造的已验证文案");
  });
});

function ConflictDialogHarness({ model }: Readonly<{ model: ConflictDialogModel }>): ReactNode {
  const [isOpen, setIsOpen] = useState(false);
  return createElement(
    "div",
    null,
    createElement(
      "button",
      {
        onClick: () => {
          setIsOpen(true);
        },
        type: "button"
      },
      "打开冲突对话框"
    ),
    isOpen
      ? createElement(ConflictDialog, {
          model,
          onDismiss: () => {
            setIsOpen(false);
          }
        })
      : null
  );
}

describe("ConflictDialog", () => {
  const baseModel: ConflictDialogModel = {
    kind: "conflict",
    title: "草稿已在其他位置更新",
    description: "请比较服务端版本与当前本地快照。",
    serverSnapshot: {
      kind: "text",
      label: "云端版本",
      content: "服务端第二版"
    },
    localSnapshot: {
      kind: "text",
      label: "本地版本",
      content: "本地尚未保存的内容"
    }
  };

  it("缺少 actions 时只读展示本地/服务端快照，仅保留安全关闭控制", () => {
    render(createElement(ConflictDialog, { model: baseModel }));

    const dialog = screen.getByRole("dialog");
    expect(dialog).toHaveTextContent("服务端第二版");
    expect(dialog).toHaveTextContent("本地尚未保存的内容");
    expect(dialog).toHaveTextContent("当前只能查看，无法修改");
    expect(screen.getAllByRole("heading", { level: 3 }).map((heading) => heading.textContent)).toEqual([
      "本地版本",
      "云端版本"
    ]);
    expect(screen.getAllByRole("button")).toHaveLength(1);
    const dismissButton = screen.getByRole("button", { name: "关闭冲突对话框" });
    expect(dismissButton).toBeEnabled();

    fireEvent.click(dismissButton);

    expect(dialog).not.toHaveAttribute("open");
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
              label: "打开最新版本",
              intent: "secondary",
              onSelect: onLoadServer
            }
          ]
        }
      })
    );

    expect(screen.getAllByRole("button")).toHaveLength(2);
    fireEvent.click(screen.getByRole("button", { name: "打开最新版本" }));
    expect(onLoadServer).toHaveBeenCalledTimes(1);
  });

  it("完整保留契约允许的 Rule 组合快照与 500,000 字符 L2 草稿", () => {
    const ruleSnapshot = `${"纲".repeat(20_000)}${"约".repeat(32 * 1024)}${"钩".repeat(16 * 1024)}`;
    const draftSnapshot = "稿".repeat(500_000);
    const onLoadServer = vi.fn();
    render(
      createElement(ConflictDialog, {
        model: {
          ...baseModel,
          serverSnapshot: { kind: "text", label: "服务端规则", content: ruleSnapshot },
          localSnapshot: { kind: "text", label: "本地草稿", content: draftSnapshot },
          actions: [
            {
              kind: "action",
              id: "load-server",
              label: "打开最新版本",
              intent: "secondary",
              onSelect: onLoadServer
            }
          ]
        }
      })
    );

    const dialog = screen.getByRole("dialog");
    const snapshots = dialog.querySelectorAll("pre");
    expect(dialog).toHaveAttribute("data-integrity", "verified");
    expect(snapshots).toHaveLength(2);
    expect(snapshots[0]?.textContent).toHaveLength(draftSnapshot.length);
    expect(snapshots[1]?.textContent).toHaveLength(ruleSnapshot.length);
    expect(screen.getByRole("button", { name: "打开最新版本" })).toBeEnabled();
  });

  it("用 native modal 打开，移动焦点，并在 Escape 关闭后恢复触发点", () => {
    const showModal = vi.spyOn(HTMLDialogElement.prototype, "showModal");
    render(createElement(ConflictDialogHarness, { model: baseModel }));
    const opener = screen.getByRole("button", { name: "打开冲突对话框" });
    opener.focus();

    fireEvent.click(opener);

    const dialog = screen.getByRole("dialog");
    expect(showModal).toHaveBeenCalledTimes(1);
    expect(dialog).toHaveAttribute("open");
    expect(screen.getByRole("button", { name: "关闭冲突对话框" })).toHaveFocus();

    fireEvent(dialog, new Event("cancel", { bubbles: true, cancelable: true }));

    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(opener).toHaveFocus();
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
    expect(screen.queryByRole("button", { name: "覆盖" })).not.toBeInTheDocument();
    expect(screen.getAllByRole("button")).toHaveLength(1);
    first.unmount();

    render(createElement(ConflictDialog, { model: malformedSnapshot as ConflictDialogModel }));
    expect(screen.getByRole("dialog")).toHaveTextContent("暂时无法对比这两份内容");
    expect(screen.queryByRole("button", { name: "覆盖" })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "关闭冲突对话框" })).toBeEnabled();
  });
});
