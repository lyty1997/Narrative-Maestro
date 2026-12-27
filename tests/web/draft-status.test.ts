// @vitest-environment jsdom

/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：验证草稿状态可见性、未知结果重读、离页备份和卸载后的旧请求。
 */

import { createElement, StrictMode } from "react";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DraftPatchResponse } from "@narrative-maestro/shared";
import { SyncStatus } from "../../apps/web/src/features/editor/sync-status.tsx";
import { blocked, denied, DraftFixture } from "../helpers/draft-sync.ts";
import { draftSamples as d } from "../helpers/draft-fixture.ts";
import { pending } from "../helpers/editor-startup.ts";

let f: DraftFixture;
beforeEach(() => {
  vi.useFakeTimers();
  f = new DraftFixture();
});
afterEach(async () => {
  cleanup();
  f.close();
  await vi.advanceTimersByTimeAsync(0);
  vi.useRealTimers();
  vi.restoreAllMocks();
});
const status = () => screen.getByRole("status").textContent;
const unload = (): Event => {
  const event = new Event("beforeunload", { cancelable: true });
  act(() => {
    window.dispatchEvent(event);
  });
  return event;
};
const wait = async (ms = 0): Promise<void> => {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
};

describe("#210 状态与资源归还", () => {
  it("初始、未保存、仅本地、在途和确认入云分开显示", async () => {
    const sync = await f.open();
    const waiting = blocked<DraftPatchResponse>();
    f.handler = () => waiting.promise;
    render(createElement(StrictMode, null, createElement(SyncStatus, { sync })));
    expect(status()).toBe("当前为正式版。");
    expect(unload().defaultPrevented).toBe(false);
    act(() => {
      sync.change("甲");
    });
    expect(status()).toMatch(/尚未保存/u);
    await wait(2_000);
    act(() => {
      sync.change("乙");
    });
    await wait(3_000);
    expect(status()).toMatch(/本机备份/u);
    await wait(2_000);
    expect(status()).toMatch(/正在保存/u);
    waiting.finish(f.commit(0));
    await wait();
    expect(status()).toBe("草稿已保存到作品。");
    expect(unload().defaultPrevented).toBe(false);
    expect(f.attempts).toHaveLength(1);
  });
  it("配额不足不阻断在线同步，始终显示本地备份失败", async () => {
    const sync = await f.open();
    f.env.fault = "quota";
    render(createElement(SyncStatus, { sync }));
    act(() => {
      sync.change("新输入");
    });
    await wait(5_000);
    expect(status()).toBe("草稿已保存到作品。 本机备份失败。");
    expect(f.copies.working).toBeNull();
  });
  it("离页只尝试，不把已发出当确认。组件卸载加销毁后移除 listener 与 timer", async () => {
    const sync = await f.open();
    const pending = blocked<DraftPatchResponse>();
    f.handler = () => pending.promise;
    const ui = render(createElement(SyncStatus, { sync }));
    act(() => {
      sync.change("离开前");
    });
    const event = unload();
    expect(event.defaultPrevented).toBe(true);
    expect(f.copies.working?.content).toBe("离开前");
    await wait();
    expect(status()).toBe("正在保存草稿…");
    expect(f.attempts).toHaveLength(1);
    ui.unmount();
    sync.destroy();
    const raw = f.raw;
    expect(unload().defaultPrevented).toBe(false);
    pending.finish(f.commit(0));
    await wait(65_000);
    expect(f.reads).toBe(0);
    expect(f.raw).toBe(raw);
    expect(f.attempts).toHaveLength(1);
    expect(vi.getTimerCount()).toBe(0);
  });
  it("未解决的竞争在恢复和离页时不发起任何自动写入", async () => {
    const sync = await f.open(d.known, pending, { revision: 8 });
    render(createElement(SyncStatus, { sync }));
    expect(status()).toMatch(/冲突/u);
    expect(unload().defaultPrevented).toBe(true);
    await wait(300_000);
    expect(f.env.writes).toHaveLength(0);
    expect(f.attempts).toHaveLength(0);
    expect(screen.queryByRole("button")).toBeNull();
  });
  it("网络失败提示原请求编号，未知只提供重读入口，回执后的真实读取可解除冻结", async () => {
    const sync = await f.open();
    f.handler = (write) => {
      f.committed(write);
      throw denied(503, "system.dependency_unavailable");
    };
    render(createElement(SyncStatus, { sync }));
    act(() => {
      sync.change("有回执丢失风险");
    });
    await wait(5_000);
    expect(status()).toMatch(/还不能确定草稿是否已保存/u);
    const alert = screen.getByRole("alert").textContent;
    expect(alert).toMatch(/请求/u);
    expect(alert).not.toContain("有回执丢失风险");
    fireEvent.click(screen.getByRole("button", { name: "查看保存结果" }));
    await wait();
    expect(f.reads).toBe(2);
    expect(f.attempts).toHaveLength(1);
    expect(status()).toBe("草稿已保存到作品。");
    expect(screen.queryByRole("alert")).toBeNull();
  });
});
