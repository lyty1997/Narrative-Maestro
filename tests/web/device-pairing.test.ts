// @vitest-environment jsdom

/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：核对网页设备登录仅在主动点击时出码，取消使用原窗口并清除页面短码。
 */

import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { createElement } from "react";
import { afterEach, it, expect, vi } from "vitest";
import { createUuidV7 } from "@narrative-maestro/shared";
import { ComputerGuide } from "../../apps/web/src/features/cli/computer-guide.tsx";
import { disposeDefaultAuthEpochCoordinator } from "../../apps/web/src/api/browser-auth-epoch-platform.ts";

vi.mock("../../apps/web/src/features/auth/provider.tsx", () => ({
  useAuthSession: () => ({
    state: {
      kind: "authenticated",
      session: {
        user: { id: "00000000-0000-7000-8000-000000000001", email: "author@example.test" },
        tenant: { id: "00000000-0000-7000-8000-000000000002", name: "样书空间" }
      }
    }
  })
}));
afterEach(async () => {
  cleanup();
  vi.unstubAllGlobals();
  await disposeDefaultAuthEpochCoordinator();
  Reflect.deleteProperty(window.navigator, "locks");
});
it("打开设置只查询，主动出码和取消使用 CSRF，刷新不再显示短码", async () => {
  Object.defineProperty(window.navigator, "locks", {
    configurable: true,
    value: {
      request: (_name: string, _options: LockOptions, operation: () => Promise<unknown>) => operation()
    }
  });
  const id = createUuidV7(),
    host = "192.168.10.5";
  let phase = "idle";
  const writes: unknown[] = [];
  const reply = (data: unknown) =>
    Promise.resolve(Response.json({ data, meta: { request_id: createUuidV7(), trace_id: createUuidV7() } }));
  vi.stubGlobal("fetch", (path: string, options: RequestInit) => {
    if (path === "/api/auth/csrf") return reply({ csrf_token: "fixture" });
    if (path === "/api/v1/account/author-setup")
      return reply({ state: "unset", version: null, expires_at: null });
    expect(path).toBe("/api/v1/cli-device-pairing");
    if (options.method === "GET")
      return reply({
        ready: true,
        hosts: [host],
        phase,
        id: phase === "idle" ? null : id,
        failed: false,
        device: null
      });
    writes.push([options.method, new Headers(options.headers).get("X-CSRF-Token"), options.body]);
    if (options.method === "POST") {
      phase = "waiting";
      return reply({ id, host, port: 34567, expires: Date.now() + 300000, code: "ABCD-2345" });
    }
    phase = "idle";
    return reply({ cancelled: true });
  });
  const { container } = render(createElement(ComputerGuide));
  const dialog = container.querySelector("dialog");
  if (!dialog) throw new Error();
  dialog.showModal = () => {
    dialog.open = true;
  };
  fireEvent.click(screen.getByRole("button", { name: "设置" }));
  await screen.findByText(host);
  expect(writes).toHaveLength(0);
  fireEvent.click(screen.getByRole("button", { name: "连接新电脑" }));
  await screen.findByText("ABCD-2345");
  fireEvent.click(screen.getByRole("button", { name: "取消配对" }));
  await waitFor(() => {
    expect(screen.queryByText("ABCD-2345")).toBeNull();
  });
  expect(writes).toEqual([
    ["POST", "fixture", JSON.stringify({ host })],
    ["DELETE", "fixture", JSON.stringify({ id })]
  ]);
});

it("原站管理员确认后只发一次，切换后不回显，补发丢响应时只查状态", async () => {
  Object.defineProperty(window.navigator, "locks", {
    configurable: true,
    value: { request: (_n: string, _o: LockOptions, op: () => Promise<unknown>) => op() }
  });
  const reply = (data: unknown) =>
    Promise.resolve(Response.json({ data, meta: { request_id: createUuidV7(), trace_id: createUuidV7() } }));
  const version = createUuidV7();
  const code = "a".repeat(22);
  const pending = { state: "pending", version, expires_at: new Date(Date.now() + 1800000).toISOString() };
  const writes: unknown[] = [];
  vi.stubGlobal("fetch", (path: string, options: RequestInit) => {
    if (path === "/api/auth/csrf") return reply({ csrf_token: "fixture" });
    if (path === "/api/v1/cli-device-pairing")
      return reply({
        ready: true,
        hosts: ["192.168.10.5"],
        id: null,
        failed: false,
        phase: "idle",
        device: null
      });
    expect(path).toBe("/api/v1/account/author-setup");
    if (options.method === "GET")
      return reply(writes.length ? pending : { state: "unset", version: null, expires_at: null });
    expect(new Headers(options.headers).get("X-CSRF-Token")).toBe("fixture");
    expect(new Headers(options.headers).has("Idempotency-Key")).toBe(false);
    if (typeof options.body !== "string") throw Error("需要 JSON 请求体");
    writes.push(JSON.parse(options.body));
    return writes.length === 1 ? reply({ ...pending, setup_code: code }) : Promise.reject(new Error("lost"));
  });
  const { container } = render(createElement(ComputerGuide));
  const dialog = container.querySelector("dialog");
  if (!dialog) throw Error();
  dialog.showModal = () => {
    dialog.open = true;
  };
  const click = async (name: string) => fireEvent.click(await screen.findByRole("button", { name }));
  await click("设置");
  await click("账号管理");
  await click("生成一次性设置码");
  expect(writes).toHaveLength(0);
  const confirm = await screen.findByRole("button", { name: "确认生成" });
  fireEvent.click(confirm);
  fireEvent.click(confirm);
  await screen.findByText(code);
  expect(writes).toEqual([
    {
      expected_user_id: "00000000-0000-7000-8000-000000000001",
      expected_tenant_id: "00000000-0000-7000-8000-000000000002",
      expected_version: null
    }
  ]);
  await click("设备连接");
  expect(screen.queryByText(code)).toBeNull();
  await click("账号管理");
  await click("重新生成");
  await screen.findByText(/旧码立即失效/u);
  await click("确认生成");
  await click("查询状态");
  await screen.findByText("已签发");
  expect(writes).toHaveLength(2);
  expect(writes[1]).toMatchObject({ expected_version: version });
  expect(screen.queryByText(code)).toBeNull();
});

it("原站未开启设备连接仍能补发过期码，切换后丢弃迟到明文并在已设密时停用", async () => {
  Object.defineProperty(window.navigator, "locks", {
    configurable: true,
    value: { request: (_n: string, _o: LockOptions, op: () => Promise<unknown>) => op() }
  });
  const version = createUuidV7();
  const code = "b".repeat(22);
  const reply = (data: unknown) =>
    Response.json({ data, meta: { request_id: createUuidV7(), trace_id: createUuidV7() } });
  let deliver: ((response: Response) => void) | undefined;
  let issued = 0;
  vi.stubGlobal("fetch", async (path: string, options: RequestInit) => {
    if (path === "/api/auth/csrf") return reply({ csrf_token: "fixture" });
    expect(path).toBe("/api/v1/account/author-setup");
    if (options.method === "GET")
      return reply(
        issued
          ? { state: "configured", version: null, expires_at: null }
          : { state: "expired", version, expires_at: new Date(Date.now() - 60000).toISOString() }
      );
    if (typeof options.body !== "string") throw Error("需要 JSON 请求体");
    expect(options.body).toContain(version);
    issued++;
    return await new Promise<Response>((resolve) => {
      deliver = resolve;
    });
  });
  const { container } = render(createElement<{ pairing?: boolean }>(ComputerGuide, { pairing: false }));
  const dialog = container.querySelector("dialog");
  if (!dialog) throw Error();
  dialog.showModal = () => {
    dialog.open = true;
  };
  const click = async (name: string) => fireEvent.click(await screen.findByRole("button", { name }));
  await click("设置");
  await click("账号管理");
  await screen.findByText("已过期");
  await click("重新生成");
  await click("确认生成");
  await waitFor(() => {
    expect(issued).toBe(1);
  });
  await click("设备连接");
  await act(async () => {
    if (!deliver) throw Error("未发出补发请求");
    deliver(
      reply({
        state: "pending",
        version: createUuidV7(),
        expires_at: new Date(Date.now() + 1800000).toISOString(),
        setup_code: code
      })
    );
    await Promise.resolve();
  });
  await click("账号管理");
  await screen.findByText("已设密");
  expect(screen.queryByRole("button", { name: /生成/u })).toBeNull();
  expect(container.textContent.includes(code)).toBe(false);
  for (const store of [localStorage, sessionStorage])
    expect(JSON.stringify(store).includes(code)).toBe(false);
  expect(issued).toBe(1);
});
