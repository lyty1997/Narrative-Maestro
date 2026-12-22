// @vitest-environment jsdom

/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：检查早期历史监听与应用内导航、备份警告和卸载的边界。
 */

import { act, render, renderHook, screen } from "@testing-library/react";
import { createElement, type PropsWithChildren } from "react";
import { describe, expect, it, vi } from "vitest";
import { useAppRouter } from "../../apps/web/src/api/navigation.ts";
import { BackupWarning, LeaveContext, LeaveGuard } from "../../apps/web/src/ui/leave-guard.tsx";
import "../../apps/web/instrumentation-client.ts";
import {
  entry,
  click,
  editorAuth,
  editorFixture,
  setupEditorRoute,
  change,
  source,
  savedLocal,
  storageKey
} from "../helpers/editor-session.ts";
import { draftSamples as d } from "../helpers/draft-fixture.ts";
const router = vi.hoisted(() => ({ push: vi.fn(), replace: vi.fn() }));
vi.mock("../../apps/web/node_modules/next/navigation.js", () => ({ useRouter: () => router }));
vi.mock("../../apps/web/src/features/auth/provider.tsx", () => ({ useAuthSession: () => editorAuth }));
setupEditorRoute();

const later = "保留草稿稍后再编";
const message = "离开前最后输入。";
function wrapper(guard: LeaveGuard) {
  return function Provide({ children }: PropsWithChildren) {
    return createElement(LeaveContext.Provider, { value: guard }, children);
  };
}
describe("#214 原生历史与应用导航", () => {
  it.each(["push", "replace"] as const)("%s 允许取消，授权后仅一次，保留原位置选项", async (mode) => {
    router[mode].mockClear();
    const t = editorFixture();
    const app = await t.open();
    const route = renderHook(useAppRouter, { wrapper: wrapper(app.guard) });
    await click(entry);
    await click("显示格式标记");
    change(message);
    act(() => {
      route.result.current[mode]("/取消");
      route.result.current[mode]("/迟到");
    });
    expect(router[mode]).not.toHaveBeenCalled();
    await click("继续编辑");
    expect(source()).toHaveValue(message);
    act(() => {
      route.result.current[mode]("/返回", { scroll: false });
    });
    await click(later);
    expect(router[mode]).toHaveBeenCalledExactlyOnceWith("/返回", { scroll: false });
    expect(savedLocal()?.working?.content).toBe(message);
    expect(t.writes).toHaveLength(0);
  });
  it.each(["冲突", "损坏", "正常"] as const)("路由替换对 %s 未经授权绝不改写本机", async (mode) => {
    router.replace.mockClear();
    const t = editorFixture(mode === "冲突" ? d.unknown : d.absent);
    if (mode === "损坏") localStorage.setItem(storageKey, "{");
    const app = await t.open();
    const hook = renderHook(useAppRouter, { wrapper: wrapper(app.guard) });
    await click(mode === "冲突" ? "继续编辑" : entry);
    if (mode === "冲突") await click("稍后处理");
    else if (mode === "损坏") await screen.findByText(/读不到这台设备上的草稿/u);
    else await click("显示格式标记");
    act(() => {
      hook.result.current.replace("/列表");
    });
    if (mode !== "损坏") {
      expect(router.replace).not.toHaveBeenCalled();
      await click(later);
    }
    expect(router.replace).toHaveBeenCalledOnce();
    expect(localStorage.getItem(storageKey)).toBe(mode === "损坏" ? "{" : null);
    expect(t.writes).toEqual([]);
  });
  it.each([-3, -1, 1, 2])("先恢复原位置再弹窗，确认后走原方向 %i", (delta) => {
    const guard = new LeaveGuard();
    let index = 4;
    vi.stubGlobal("navigation", {
      get currentEntry() {
        return { index };
      }
    });
    const next = vi.fn(),
      ask = vi.fn<Parameters<LeaveGuard["bind"]>[0]>();
    const go = vi.spyOn(history, "go").mockImplementation(() => undefined);
    const move = (to: number): void => {
      index = to;
      window.dispatchEvent(new PopStateEvent("popstate"));
    };
    window.addEventListener("popstate", next);
    const stop = guard.bind(ask);
    try {
      move(4 + delta);
      expect(go).toHaveBeenCalledExactlyOnceWith(-delta);
      expect(next).not.toHaveBeenCalled();
      expect(ask).not.toHaveBeenCalled();
      move(4);
      expect(ask).toHaveBeenCalledExactlyOnceWith("route", expect.any(Function));
      expect(next).not.toHaveBeenCalled();
      const proceed = ask.mock.calls[0]?.[1];
      stop();
      proceed?.();
      expect(go.mock.calls).toEqual([[-delta], [delta]]);
      move(4 + delta);
      expect(next).toHaveBeenCalledOnce();
    } finally {
      stop();
      window.removeEventListener("popstate", next);
    }
  });
  it("无历史索引时仍保护原路由，退出后清除监听", () => {
    const guard = new LeaveGuard(),
      ask = vi.fn<Parameters<LeaveGuard["bind"]>[0]>();
    const rewind = vi.spyOn(history, "back").mockImplementation(() => undefined);
    const push = vi.spyOn(history, "pushState").mockImplementation(() => undefined);
    const stop = guard.bind(ask);
    window.dispatchEvent(new PopStateEvent("popstate"));
    expect(push).toHaveBeenCalledExactlyOnceWith(history.state, "", location.href);
    expect(rewind).not.toHaveBeenCalled();
    stop();
    ask.mock.calls[0]?.[1]();
    expect(rewind).toHaveBeenCalledOnce();
    window.dispatchEvent(new PopStateEvent("popstate"));
    expect(push).toHaveBeenCalledOnce();
  });
  it("拒绝覆盖尚在生效的编辑期，旧的解绑不能移除下一次", () => {
    const guard = new LeaveGuard();
    const off = guard.bind(vi.fn());
    expect(() => guard.bind(vi.fn())).toThrow();
    off();
    const second = vi.fn(),
      stop = guard.bind(second);
    off();
    expect(guard.intercept("logout", vi.fn())).toBe(true);
    expect(second).toHaveBeenCalledOnce();
    stop();
    expect(guard.intercept("logout", vi.fn())).toBe(false);
  });
  it.each([false, true])("退出丢稿警告在存储拒绝 %s 时仍可关闭", async (denied) => {
    const guard = new LeaveGuard();
    if (denied) {
      vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
        throw Error("禁止读取");
      });
      vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
        throw Error("禁止写入");
      });
      vi.spyOn(Storage.prototype, "removeItem").mockImplementation(() => {
        throw Error("禁止清理");
      });
    } else new LeaveGuard().report();
    render(createElement(BackupWarning, { guard }));
    if (denied)
      act(() => {
        guard.report();
      });
    expect(screen.getByRole("alert")).toHaveTextContent("最新修改可能未保存");
    await click("知道了");
    expect(guard.warning()).toBe(false);
    expect(screen.queryByRole("alert")).toBeNull();
    expect(sessionStorage.length).toBe(0);
  });
});
