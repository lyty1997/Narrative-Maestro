// @vitest-environment jsdom

/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：在真实授权弹窗中核对服务端截止、同书变更和失联后的只读恢复。
 */

import { createElement } from "react";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  createUuidV7 as uuid,
  type CliBoundGrant,
  type ProjectResource,
  type CliBoundCatalogGrant
} from "@narrative-maestro/shared";
import type * as Materials from "../../apps/web/src/features/cli/materials.ts";
import type * as Client from "../../apps/web/src/api/client.ts";
import { ExternalAssistant } from "../../apps/web/src/features/cli/external-assistant.tsx";
import { CatalogAssistant } from "../../apps/web/src/features/cli/catalog-assistant.tsx";
import { announceGrantChange } from "../../apps/web/src/features/cli/lifetime.ts";
import {
  activeGrant,
  createGrant,
  extendGrant,
  grantOverview,
  revokeGrant
} from "../../apps/web/src/features/cli/api.ts";
import { catalogPage, saveCatalog } from "../../apps/web/src/features/cli/catalog-api.ts";
import { blocked, denied } from "../helpers/draft-sync.ts";

const { preview } = vi.hoisted(() => ({ preview: vi.fn() }));
vi.mock("../../apps/web/src/api/client.ts", async (load) => ({
  ...(await load<typeof Client>()),
  requestJson: preview
}));

vi.mock("../../apps/web/src/features/auth/provider.tsx", () => ({
  useAuthSession: () => ({
    state: { kind: "authenticated", session: { user: { id: "author" }, tenant: { id: "workspace" } } }
  })
}));
vi.mock("../../apps/web/src/api/browser-auth-epoch-platform.ts", () => ({
  getDefaultAuthEpochCoordinator: () => ({
    captureLease: () => ({ epochId: "original", signal: new AbortController().signal }),
    assertCurrent: vi.fn()
  })
}));
vi.mock("../../apps/web/src/features/cli/materials.ts", async (load) => ({
  ...(await load<typeof Materials>()),
  loadMenu: () => Promise.resolve({ choices: [], targets: [] })
}));
vi.mock("../../apps/web/src/features/cli/api.ts", () => ({
  grantOverview: vi.fn(),
  activeGrant: vi.fn(),
  createGrant: vi.fn(),
  revokeGrant: vi.fn(),
  extendGrant: vi.fn()
}));
vi.mock("../../apps/web/src/features/cli/catalog-api.ts", () => ({
  catalogPage: vi.fn(),
  saveCatalog: vi.fn(),
  catalogBooks: () => Promise.resolve([])
}));

const start = Date.UTC(2026, 11, 17, 10);
const date = (offset: number) => new Date(start + offset).toISOString();
const project: ProjectResource = {
  id: uuid(),
  title: "合成样书",
  template_id: "xuanhuan",
  status: "WRITING",
  guidance_level: "balanced",
  auto_advance: false,
  git_repo_ready: true,
  model_preferences: {},
  style_config: {},
  monthly_cost_limit_microunits: 0,
  currency: "CNY",
  created_at: date(-3600000),
  updated_at: date(-3600000)
};
const first: CliBoundGrant = {
  grant_id: uuid(),
  scope: "project",
  project_id: project.id,
  title: project.title,
  state: "active",
  period_kind: "creation",
  basis_id: uuid(),
  allow: [],
  chapter_id: null,
  materials: [],
  created_at: date(-60000),
  expires_at: date(2000),
  binding: { mode: "independent", sharing: "device", device_name: "初次设备", session_id: uuid() }
};
function overview(...items: CliBoundGrant[]) {
  const active = items.find((item) => item.state === "active") ?? null;
  return { items, active, activeId: active?.grant_id ?? null, next: null };
}
const read = vi.mocked(grantOverview);
const channel = () => "nm.cli.grants.original." + project.id;
const catalogGrant: CliBoundCatalogGrant = {
  grant_id: uuid(),
  binding: null,
  state: "active",
  project_ids: [project.id],
  created_at: date(-2000),
  expires_at: date(1000)
};
const showModal = Object.getOwnPropertyDescriptor(HTMLDialogElement.prototype, "showModal");
const close = Object.getOwnPropertyDescriptor(HTMLDialogElement.prototype, "close");
class Channel {
  static living = new Set<Channel>();
  readonly name: string;
  onmessage: ((event: MessageEvent<unknown>) => void) | null = null;
  constructor(name: string) {
    this.name = name;
    Channel.living.add(this);
  }
  postMessage(value: unknown): void {
    for (const peer of Channel.living)
      if (peer !== this && peer.name === this.name)
        peer.onmessage?.(new MessageEvent("message", { data: value }));
  }
  close(): void {
    Channel.living.delete(this);
  }
}

beforeEach(() => {
  vi.useFakeTimers({ now: start, toFake: ["Date", "setTimeout", "clearTimeout"] });
  vi.stubGlobal("BroadcastChannel", Channel);
  vi.stubGlobal("fetch", vi.fn());
  Object.defineProperty(HTMLDialogElement.prototype, "showModal", {
    configurable: true,
    value(this: HTMLDialogElement) {
      this.open = true;
    }
  });
  Object.defineProperty(HTMLDialogElement.prototype, "close", {
    configurable: true,
    value(this: HTMLDialogElement) {
      this.open = false;
    }
  });
  read.mockResolvedValue(overview(first));
});
afterEach(() => {
  cleanup();
  const remaining = Channel.living.size;
  Channel.living.clear();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.resetAllMocks();
  for (const [name, original] of Object.entries({ showModal, close })) {
    if (original) Object.defineProperty(HTMLDialogElement.prototype, name, original);
    else Reflect.deleteProperty(HTMLDialogElement.prototype, name);
  }
  expect(remaining).toBe(0);
});

async function dispatch(action: () => void) {
  await act(async () => {
    action();
    await Promise.resolve();
  });
}
async function click(name: string) {
  await dispatch(() => {
    fireEvent.click(screen.getByRole("button", { name }));
  });
}
async function open() {
  render(createElement(ExternalAssistant, { project }));
  expect(read).not.toHaveBeenCalled();
  await click("外部助手");
  expect(screen.getByText(/已授权/u)).toBeVisible();
  expect(read).toHaveBeenCalledOnce();
}
async function advance(ms: number) {
  await act(() => vi.advanceTimersByTimeAsync(ms));
}
async function emit(name: string) {
  await dispatch(() => {
    window.dispatchEvent(new Event(name));
  });
}

it("授权卡到点只读复核，按写作机延期后的新截止再次核实到期", async () => {
  await open();
  const extended = { ...first, expires_at: date(5000) };
  read
    .mockResolvedValueOnce(overview(extended))
    .mockResolvedValue(overview({ ...extended, state: "expired" }));
  await advance(2000);
  expect(read).toHaveBeenCalledTimes(2);
  expect(screen.getByRole("button", { name: "延长" })).toBeEnabled();
  await advance(3000);
  expect(screen.getByText(/已自动收回/u)).toBeVisible();
  expect(screen.queryByRole("button", { name: "延长" })).toBeNull();
  expect(screen.queryByRole("button", { name: "结束本次创作" })).toBeNull();
  expect(fetch).not.toHaveBeenCalled();
});

it("页面恢复以原书回读为准，快钟不误判失效，慢钟不掩盖收回", async () => {
  vi.setSystemTime(start + 310000);
  await open();
  await emit("focus");
  expect(read).toHaveBeenCalledTimes(2);
  expect(screen.getByText(/已授权/u)).toBeVisible();
  await advance(1000);
  expect(read).toHaveBeenCalledTimes(2);
  await emit("pagehide");
  vi.setSystemTime(start - 310000);
  read.mockResolvedValue(overview({ ...first, state: "revoked" }));
  await emit("pageshow");
  expect(screen.getByText(/已收回/u)).toBeVisible();
  expect(read.mock.calls.every(([id]) => id === project.id)).toBe(true);
});

it("同一登录同书变更只触发核实，换发后不把旧操作转给新授权", async () => {
  await open();
  await click("延长");
  const old = { ...first, state: "revoked" } as const;
  const next: CliBoundGrant = {
    ...first,
    grant_id: uuid(),
    binding: { mode: "independent", sharing: "device", device_name: "新设备", session_id: uuid() }
  };
  read.mockResolvedValue(overview(next, old));
  const peer = new Channel(channel());
  const other = new Channel(channel() + "-other");
  try {
    await dispatch(() => {
      announceGrantChange(uuid(), null);
      other.postMessage(null);
    });
    expect(read).toHaveBeenCalledOnce();
    await dispatch(() => {
      peer.postMessage(null);
    });
    expect(screen.getByText(/新设备/u)).toBeVisible();
    expect(screen.getByText(/已收回/u)).toBeVisible();
    expect(screen.queryByLabelText("新截止时间")).toBeNull();
    const notice = vi.fn();
    peer.onmessage = notice;
    read.mockResolvedValue(overview({ ...next, state: "expired" }, old));
    await dispatch(() => {
      announceGrantChange(project.id, next.grant_id);
    });
    expect(screen.getByText(/已自动收回/u)).toBeVisible();
    expect(notice).toHaveBeenCalledOnce();
  } finally {
    peer.close();
    other.close();
  }
});

it("失联或查询失败时标为待核实，重连或再次聚焦可恢复", async () => {
  await open();
  await emit("offline");
  expect(screen.getByText(/待核实/u)).toBeVisible();
  expect(screen.queryByText(/已授权/u)).toBeNull();
  await advance(3000);
  expect(read).toHaveBeenCalledOnce();
  read.mockRejectedValueOnce(new Error("暂时不可用"));
  await emit("online");
  expect(read).toHaveBeenCalledTimes(2);
  expect(screen.getByText(/待核实/u)).toBeVisible();
  read.mockResolvedValue(overview({ ...first, state: "expired" }));
  await emit("focus");
  expect(screen.queryByText(/待核实/u)).toBeNull();
  expect(screen.getByText(/已自动收回/u)).toBeVisible();
});

it("慢钟时仍定期核实，查询失败暂停授权操作，手动复核后再恢复", async () => {
  vi.setSystemTime(start - 310000);
  await open();
  read.mockRejectedValueOnce(new Error("暂时不可用"));
  await advance(60000);
  expect(screen.getByText(/待核实/u)).toBeVisible();
  expect(screen.getByRole("button", { name: "延长" })).toBeDisabled();
  expect(screen.getByRole("button", { name: "结束本次创作" })).toBeDisabled();
  await click("重新核对");
  expect(read).toHaveBeenCalledTimes(3);
  expect(screen.getByRole("button", { name: "延长" })).toBeEnabled();
  expect(screen.queryByText(/待核实/u)).toBeNull();
});

it("后台标签页暂停计时，返回前台后核实服务端已结束的授权", async () => {
  await open();
  const hidden = vi.spyOn(document, "hidden", "get");
  try {
    hidden.mockReturnValue(true);
    await dispatch(() => {
      document.dispatchEvent(new Event("visibilitychange"));
    });
    await advance(90000);
    expect(read).toHaveBeenCalledOnce();
    read.mockResolvedValue(overview({ ...first, state: "expired" }));
    hidden.mockReturnValue(false);
    await dispatch(() => {
      document.dispatchEvent(new Event("visibilitychange"));
    });
    expect(read).toHaveBeenCalledTimes(2);
    expect(screen.getByText(/已自动收回/u)).toBeVisible();
  } finally {
    hidden.mockRestore();
  }
});

it("同一窗口后一次核验取消前次，迟到答复不能恢复已收回授权", async () => {
  await open();
  const delayed = blocked<ReturnType<typeof overview>>();
  read.mockReturnValueOnce(delayed.promise);
  await emit("focus");
  const signal = read.mock.calls[1]?.[1].signal;
  expect(signal?.aborted).toBe(false);
  expect(screen.getByRole("button", { name: "延长" })).toBeDisabled();
  expect(screen.getByRole("button", { name: "结束本次创作" })).toBeDisabled();
  read.mockResolvedValue(overview({ ...first, state: "revoked" }));
  await emit("focus");
  expect(signal?.aborted).toBe(true);
  await dispatch(() => {
    delayed.finish(overview(first));
  });
  expect(screen.getByText(/已收回/u)).toBeVisible();
  expect(screen.queryByText(/已授权/u)).toBeNull();
});

it("关闭弹窗取消回读，迟到结果和旧页计时不能覆盖重开后的状态", async () => {
  await open();
  const delayed = blocked<ReturnType<typeof overview>>();
  read.mockReturnValueOnce(delayed.promise);
  await emit("focus");
  const signal = read.mock.calls[1]?.[1].signal;
  expect(signal?.aborted).toBe(false);
  await click("关闭");
  expect(signal?.aborted).toBe(true);
  expect(Channel.living.size).toBe(0);
  await advance(3000);
  expect(read).toHaveBeenCalledTimes(2);
  read.mockResolvedValue(overview({ ...first, state: "revoked" }));
  await click("外部助手");
  await dispatch(() => {
    delayed.finish(overview(first));
  });
  expect(screen.getByText(/已收回/u)).toBeVisible();
  expect(screen.queryByText(/已授权/u)).toBeNull();
});

it("历史书目许可到点也重新读取，已到期不再提供收回按钮", async () => {
  vi.mocked(catalogPage)
    .mockResolvedValueOnce({ items: [catalogGrant], next: null })
    .mockResolvedValue({ items: [{ ...catalogGrant, state: "expired" }], next: null });
  render(createElement(CatalogAssistant));
  await click("历史书目许可");
  expect(screen.getByRole("button", { name: "收回书目许可" })).toBeEnabled();
  await advance(1000);
  expect(screen.getByText(/已到期/u)).toBeVisible();
  expect(screen.queryByRole("button", { name: "收回书目许可" })).toBeNull();
  expect(read).not.toHaveBeenCalled();
  expect(catalogPage).toHaveBeenCalledTimes(2);
  expect(saveCatalog).not.toHaveBeenCalled();
});

it.each(["读取", "收回"])("历史书目许可%s失败时提示实际可重开的入口", async (operation) => {
  if (operation === "读取") vi.mocked(catalogPage).mockRejectedValueOnce(new Error());
  else {
    vi.mocked(catalogPage).mockResolvedValueOnce({ items: [catalogGrant], next: null });
    vi.mocked(saveCatalog).mockRejectedValueOnce(new Error());
  }
  render(createElement(CatalogAssistant));
  await click("历史书目许可");
  if (operation === "收回") {
    await click("收回书目许可");
    expect(saveCatalog).toHaveBeenCalledOnce();
  }
  expect(screen.getByRole("alert")).toHaveTextContent("重新打开「历史书目许可」");
});

it("作品收回丢回执后立即只读核实，收回前禁用操作，收回后清除提示", async () => {
  await open();
  const delayed = blocked<ReturnType<typeof overview>>();
  vi.mocked(revokeGrant).mockRejectedValueOnce(new Error("回执丢失"));
  read.mockReturnValueOnce(delayed.promise);
  await click("结束本次创作");
  expect(read).toHaveBeenCalledTimes(2);
  expect(screen.getByRole("button", { name: "结束本次创作" })).toBeDisabled();
  expect(screen.getByRole("button", { name: "延长" })).toBeDisabled();
  await click("结束本次创作");
  await dispatch(() => {
    delayed.finish(overview({ ...first, state: "revoked" }));
  });
  expect(screen.getByText(/已收回/u)).toBeVisible();
  expect(screen.queryByRole("alert")).toBeNull();
  expect(revokeGrant).toHaveBeenCalledOnce();
});

it("作品收回后回读失败只允许重查，仍有效时由本人沿用原号重试", async () => {
  await open();
  const revoke = vi.mocked(revokeGrant);
  revoke.mockRejectedValueOnce(denied(503, "system.dependency_unavailable"));
  read.mockRejectedValueOnce(new Error("断线"));
  await click("结束本次创作");
  expect(read).toHaveBeenCalledTimes(2);
  expect(screen.getByRole("button", { name: "结束本次创作" })).toBeDisabled();
  await click("重新核对");
  expect(revoke).toHaveBeenCalledOnce();
  expect(screen.getByRole("button", { name: "结束本次创作" })).toBeEnabled();
  const revoked = { ...first, state: "revoked" } as const;
  revoke.mockResolvedValueOnce(revoked);
  read.mockResolvedValue(overview(revoked));
  await click("结束本次创作");
  const keys = revoke.mock.calls.map(([, , op]) => op.context.idempotencyKey);
  expect(keys[0]).toBeTruthy();
  expect(keys).toEqual([keys[0], keys[0]]);
  expect(screen.getByText(/已收回/u)).toBeVisible();
});

it("历史书目收回丢回执只核对原许可，其他许可收回不清除此提示", async () => {
  const other = { ...catalogGrant, grant_id: uuid() };
  const page = vi.mocked(catalogPage);
  page.mockResolvedValueOnce({ items: [catalogGrant, other], next: null });
  const delayed = blocked<Awaited<ReturnType<typeof catalogPage>>>();
  page.mockReturnValueOnce(delayed.promise);
  vi.mocked(saveCatalog).mockRejectedValueOnce(new Error("回执丢失"));
  render(createElement(CatalogAssistant));
  await click("历史书目许可");
  const [original] = screen.getAllByRole("button", { name: "收回书目许可" });
  if (!original) throw new Error("未显示原许可");
  await dispatch(() => {
    fireEvent.click(original);
  });
  expect(original).toBeDisabled();
  expect(page).toHaveBeenCalledTimes(2);
  const retired = { ...other, state: "revoked" } as const;
  await dispatch(() => {
    delayed.finish({ items: [catalogGrant, retired], next: null });
  });
  expect(screen.getByRole("alert")).toHaveTextContent("历史书目许可");
  page.mockResolvedValue({ items: [{ ...catalogGrant, state: "revoked" }, retired], next: null });
  await emit("focus");
  expect(screen.getAllByText(/已收回/u)).toHaveLength(2);
  expect(screen.queryByRole("alert")).toBeNull();
  expect(saveCatalog).toHaveBeenCalledOnce();
});

it("延长丢回执且首次回读失败，核实新截止后撤下提示且不重发", async () => {
  await open();
  await click("延长");
  const until = "2099-01-02T10:00";
  await dispatch(() => {
    fireEvent.change(screen.getByLabelText("新截止时间"), { target: { value: until } });
  });
  vi.mocked(extendGrant).mockRejectedValueOnce(new Error("回执丢失"));
  read.mockRejectedValueOnce(new Error("断线"));
  await click("确认延长");
  expect(read).toHaveBeenCalledTimes(2);
  expect(screen.getByRole("button", { name: "确认延长" })).toBeDisabled();
  read.mockResolvedValue(overview({ ...first, expires_at: new Date(until).toISOString() }));
  await click("重新核对");
  expect(screen.queryByRole("alert")).toBeNull();
  expect(screen.queryByLabelText("新截止时间")).toBeNull();
  expect(screen.getByRole("button", { name: "延长" })).toBeEnabled();
  expect(extendGrant).toHaveBeenCalledOnce();
});

it.each(["v1", "v2", "v3"])("%s 首次授权丢回执先回读，原号重试后只显示当前授权", async (version) => {
  read.mockResolvedValue(overview());
  vi.mocked(activeGrant).mockResolvedValue(null);
  render(createElement(ExternalAssistant, { project }));
  await click("外部助手");
  await dispatch(() => {
    fireEvent.change(screen.getByLabelText("作品分享码"), { target: { value: "A".repeat(43) } });
    fireEvent.change(screen.getByLabelText("想请助手做什么"), { target: { value: "讨论开场" } });
    if (version === "v1") fireEvent.click(screen.getByLabelText("使用旧版本机前台"));
  });
  const binding =
    version === "v3"
      ? first.binding
      : ({ assistant: "codex", device_name: "初次设备", session_id: uuid() } as const);
  preview.mockResolvedValueOnce({ data: { ...binding, pending_until: date(90000) } });
  await click("核对授权");
  const create = vi.mocked(createGrant);
  create.mockRejectedValueOnce(new Error("回执丢失"));
  const delayed = blocked<ReturnType<typeof overview>>();
  read.mockReturnValueOnce(delayed.promise);
  await click("确认授权");
  expect(read).toHaveBeenCalledTimes(2);
  expect(screen.getByRole("button", { name: "确认授权" })).toBeDisabled();
  await dispatch(() => {
    delayed.fail(new Error("断线"));
  });
  expect(screen.getByRole("button", { name: "确认授权" })).toBeDisabled();
  const winner: CliBoundGrant = {
    ...first,
    grant_id: uuid(),
    binding: { mode: "independent", sharing: "device", device_name: "接手设备", session_id: uuid() }
  };
  read.mockResolvedValue(overview(winner, { ...first, state: "revoked" }));
  await click("重新核对");
  expect(screen.getByText(/还不能确定授权是否已更新/u)).toHaveTextContent("接手设备");
  expect(create).toHaveBeenCalledOnce();
  create.mockResolvedValueOnce(first);
  await click("确认授权");
  expect(create).toHaveBeenCalledTimes(2);
  const initial = create.mock.calls[0];
  expect(initial?.[1].expected_grant_id).toBeNull();
  expect(initial?.[2].context.idempotencyKey).toBeTruthy();
  expect(create.mock.calls[1]?.[1]).toEqual(initial?.[1]);
  expect(create.mock.calls[1]?.[2].context.idempotencyKey).toEqual(initial?.[2].context.idempotencyKey);
  expect(create.mock.calls[1]?.[3]).toBe(version === "v3");
  expect(screen.getByText(/接手设备/u).closest("article")).toHaveTextContent("已授权");
  expect(screen.getByText(/初次设备/u).closest("article")).toHaveTextContent("已收回");
  expect(screen.queryByRole("alert")).toBeNull();
});

it.each(["成功", "丢回执"])("同窗收回书目许可乙%s，甲保留原号和独立提示直至自身终态", async (result) => {
  const a = catalogGrant;
  const b = { ...catalogGrant, grant_id: uuid() };
  const page = vi.mocked(catalogPage);
  const save = vi.mocked(saveCatalog);
  page.mockResolvedValue({ items: [a, b], next: null });
  save.mockRejectedValue(new Error("回执丢失"));
  render(createElement(CatalogAssistant));
  await click("历史书目许可");
  const [firstCard, secondCard] = screen.getAllByRole("article");
  if (!firstCard || !secondCard) throw new Error("没有显示两份许可");
  const revoke = async (card: HTMLElement) => {
    await dispatch(() => {
      fireEvent.click(within(card).getByRole("button", { name: "收回书目许可" }));
    });
  };
  await revoke(firstCard);
  const retired = { ...b, state: "revoked" } as const;
  if (result === "成功") {
    save.mockResolvedValueOnce(retired);
    page.mockResolvedValue({ items: [a, retired], next: null });
  }
  await revoke(secondCard);
  const retained = within(firstCard).queryByRole("alert");
  await revoke(firstCard);
  const keys = save.mock.calls.map(([, op]) => op.context.idempotencyKey);
  expect(save.mock.calls.map(([input]) => input)).toEqual([a.grant_id, b.grant_id, a.grant_id]);
  expect(keys[0]).not.toBe(keys[1]);
  expect(keys[2]).toBe(keys[0]);
  expect(retained).not.toBeNull();
  page.mockResolvedValue({
    items: [{ ...a, state: "revoked" }, result === "成功" ? retired : b],
    next: null
  });
  await emit("focus");
  expect(within(firstCard).queryByRole("alert")).toBeNull();
  expect(within(secondCard).queryAllByRole("alert")).toHaveLength(result === "成功" ? 0 : 1);
  expect(save).toHaveBeenCalledTimes(3);
});

it("取消新增授权后原书收回仍按原号核对，不丢待核提示", async () => {
  await open();
  const revoke = vi.mocked(revokeGrant);
  revoke.mockRejectedValue(new Error("回执丢失"));
  await click("结束本次创作");
  await click("新增授权");
  await click("取消");
  const retained = screen.queryByText(/还不能确定是否已收回授权/u);
  await click("结束本次创作");
  const keys = revoke.mock.calls.map(([, , op]) => op.context.idempotencyKey);
  expect(keys[0]).toBeTruthy();
  expect(keys).toEqual([keys[0], keys[0]]);
  expect(retained).not.toBeNull();
});

it("同书收回与不同延期分别留号，截止更新只解除旧延期提示", async () => {
  await open();
  const revoke = vi.mocked(revokeGrant);
  const extend = vi.mocked(extendGrant);
  revoke.mockRejectedValue(new Error("回执丢失"));
  extend.mockRejectedValue(new Error("回执丢失"));
  await click("结束本次创作");
  await click("延长");
  const a = "2099-01-02T10:00";
  const b = "2099-01-02T13:00";
  for (const until of [a, b, a]) {
    await dispatch(() => {
      fireEvent.change(screen.getByLabelText("新截止时间"), { target: { value: until } });
    });
    await click("确认延长");
  }
  const keys = extend.mock.calls.map(([, , op]) => op.context.idempotencyKey);
  expect(keys[0]).not.toBe(keys[1]);
  expect(keys[2]).toBe(keys[0]);
  expect(screen.getByText(/还不能确定是否已收回授权/u)).toBeVisible();
  expect(screen.getByText(/未确认延期结果/u)).toBeVisible();
  read.mockResolvedValue(overview({ ...first, expires_at: new Date(b).toISOString() }));
  await emit("focus");
  expect(screen.queryByText(/未确认延期结果/u)).toBeNull();
  expect(screen.getByText(/还不能确定是否已收回授权/u)).toBeVisible();
  await click("结束本次创作");
  const revokeKeys = revoke.mock.calls.map(([, , op]) => op.context.idempotencyKey);
  expect(revokeKeys).toEqual([revokeKeys[0], revokeKeys[0]]);
});

it("同一确认页切换创作时长再返回原选择，未知授权复用原操作号", async () => {
  read.mockResolvedValue(overview());
  vi.mocked(activeGrant).mockResolvedValue(null);
  preview.mockResolvedValueOnce({ data: { ...first.binding, pending_until: date(90000) } });
  render(createElement(ExternalAssistant, { project }));
  await click("外部助手");
  await dispatch(() => {
    fireEvent.change(screen.getByLabelText("作品分享码"), { target: { value: "A".repeat(43) } });
    fireEvent.change(screen.getByLabelText("想请助手做什么"), { target: { value: "讨论开场" } });
  });
  await click("核对授权");
  const create = vi.mocked(createGrant);
  create.mockRejectedValue(new Error("回执丢失"));
  for (const hours of ["8 小时", "2 小时", "8 小时"]) {
    await dispatch(() => {
      fireEvent.click(screen.getByLabelText(hours));
    });
    await click("确认授权");
  }
  const keys = create.mock.calls.map(([, , op]) => op.context.idempotencyKey);
  expect(keys).toHaveLength(3);
  expect(keys[0]).not.toBe(keys[1]);
  expect(keys[2]).toBe(keys[0]);
  expect(create.mock.calls.every(([, body]) => body.expected_grant_id === null)).toBe(true);
});

it("原号收到明确交接冲突后，即使重查又为空也须本人重新确认并换号", async () => {
  read.mockResolvedValue(overview());
  vi.mocked(activeGrant).mockResolvedValue(null);
  render(createElement(ExternalAssistant, { project }));
  await click("外部助手");
  await dispatch(() => {
    fireEvent.change(screen.getByLabelText("作品分享码"), { target: { value: "A".repeat(43) } });
    fireEvent.change(screen.getByLabelText("想请助手做什么"), { target: { value: "讨论开场" } });
    fireEvent.click(screen.getByLabelText("使用旧版本机前台"));
  });
  await click("核对授权");
  const create = vi.mocked(createGrant);
  create
    .mockRejectedValueOnce(new Error("回执丢失"))
    .mockRejectedValueOnce(denied(409, "cli.handoff_changed"))
    .mockRejectedValueOnce(new Error("断线"));
  await click("确认授权");
  await click("确认授权");
  expect(screen.getByRole("alert")).toHaveTextContent("这本书的授权已变化，请重新核对");
  expect(activeGrant).toHaveBeenCalledTimes(2);
  expect(create).toHaveBeenCalledTimes(2);
  await click("确认授权");
  const keys = create.mock.calls.map(([, , op]) => op.context.idempotencyKey);
  expect(keys).toHaveLength(3);
  expect(keys[1]).toBe(keys[0]);
  expect(keys[2]).not.toBe(keys[0]);
});
