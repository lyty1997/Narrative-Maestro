// @vitest-environment jsdom

/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：用户返回修改、重新核对和退出原登录时，迟到的设备信息不得成为本次授权依据。
 */

import { createElement } from "react";
import { act, fireEvent, render } from "@testing-library/react";
import { createUuidV7 as uuid, type CliPreview, type CliGrantRequest } from "@narrative-maestro/shared";
import { it, expect, vi } from "vitest";
import type * as Client from "../../apps/web/src/api/client.ts";
import { GrantEditor } from "../../apps/web/src/features/cli/grant-editor.tsx";
import { pairName } from "../../apps/web/src/features/cli/pair-preview.tsx";

const { request } = vi.hoisted(() => ({ request: vi.fn() }));
vi.mock("../../apps/web/src/api/client.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof Client>()),
  requestJson: request
}));
function entry(name: string) {
  const data: CliPreview = {
    device_name: name,
    assistant: "codex",
    pending_until: new Date(Date.now() + 600000).toISOString(),
    session_id: uuid()
  };
  let release!: () => void;
  const response = new Promise<{ data: CliPreview }>((resolve) => {
    release = () => {
      resolve({ data });
    };
  });
  request.mockReturnValueOnce(response);
  return {
    detail: data,
    answer: async () =>
      act(async () => {
        release();
        await response;
      })
  };
}

it("同名设备的两次分享用申请尾号区分，不把申请编号称为设备编号", () => {
  const preview: CliPreview = {
    device_name: "写作电脑",
    mode: "independent",
    sharing: "device",
    pending_until: new Date(Date.now() + 600000).toISOString(),
    session_id: "018f0000-0000-7000-8000-000000123456"
  };
  const next = { ...preview, session_id: "018f0000-0000-7000-8000-000000789abc" };
  expect(pairName(preview)).toBe("所有助手共享 · 写作电脑 · 申请尾号 123456");
  expect(pairName(next)).toBe("所有助手共享 · 写作电脑 · 申请尾号 789abc");
});

it.each(["返回修改", "原登录终止"] as const)("核对期间%s，旧响应不再控制确认页", async (action) => {
  request.mockReset();
  const owner = new AbortController();
  const submit = vi.fn<(input: CliGrantRequest) => void>();
  const view = render(
    createElement(GrantEditor, {
      projectId: uuid(),
      owner: {
        signal: owner.signal,
        check() {
          owner.signal.throwIfAborted();
        },
        close() {
          owner.abort();
        }
      },
      canChat: false,
      menu: null,
      busy: false,
      submit,
      cancel: vi.fn()
    })
  );
  const input = (name: string, value: string) =>
    fireEvent.change(view.getByLabelText(name), { target: { value } });
  const click = (name: string) => fireEvent.click(view.getByRole("button", { name }));
  try {
    const first = entry("旧设备");
    input("作品分享码", "A".repeat(43));
    input("想请助手做什么", "本次提问");
    click("核对授权");
    expect(request).toHaveBeenCalledTimes(1);
    expect(view.queryByRole("button", { name: "确认授权" })).toBeNull();
    if (action === "原登录终止") {
      owner.abort();
      await first.answer();
      expect(view.queryByText(/旧设备/u)).toBeNull();
      expect(view.queryByRole("button", { name: "确认授权" })).toBeNull();
      return;
    }
    click("返回修改");
    const next = entry("新设备");
    input("作品分享码", "B".repeat(42) + "A");
    click("核对授权");
    request.mockResolvedValueOnce({
      data: [],
      meta: { active_grant_id: null },
      page: { limit: 20, cursor: null, next_cursor: null, has_more: false }
    });
    await next.answer();
    expect(view.getByText(/新设备/u)).toBeTruthy();
    await first.answer();
    expect(view.queryByText(/旧设备/u)).toBeNull();
    expect(submit).not.toHaveBeenCalled();
    click("确认授权");
    expect(submit).toHaveBeenCalledTimes(1);
    expect(submit.mock.calls[0]?.[0]).toEqual({
      pair_code: "B".repeat(42) + "A",
      expected_grant_id: null,
      session_id: next.detail.session_id,
      materials: [],
      allow: [],
      question: "本次提问"
    });
  } finally {
    view.unmount();
  }
});

it.each(["完成核对", "返回修改", "退出登录"] as const)(
  "当前助手在首屏外且同名，详情返回前%s",
  async (action) => {
    request.mockReset();
    const owner = new AbortController();
    const projectId = uuid(),
      old = uuid();
    const submit = vi.fn<(input: CliGrantRequest) => void>();
    const view = render(
      createElement(GrantEditor, {
        projectId,
        owner: {
          signal: owner.signal,
          check() {
            owner.signal.throwIfAborted();
          },
          close() {
            owner.abort();
          }
        },
        canChat: false,
        menu: null,
        busy: false,
        submit,
        cancel: vi.fn()
      })
    );
    try {
      const next = entry("写作电脑");
      const previous = {
        grant_id: old,
        project_id: projectId,
        state: "active",
        binding: { ...next.detail, session_id: uuid() },
        created_at: new Date().toISOString()
      };
      let resolve!: (value: unknown) => void;
      const delayed = new Promise((r) => {
        resolve = r;
      });
      request
        .mockResolvedValueOnce({
          data: Array.from({ length: 20 }, () => ({ ...previous, state: "revoked", grant_id: uuid() })),
          meta: { active_grant_id: old },
          page: { limit: 20, cursor: null, next_cursor: "older", has_more: true }
        })
        .mockReturnValueOnce(delayed);
      fireEvent.change(view.getByLabelText("作品分享码"), { target: { value: "A".repeat(43) } });
      fireEvent.change(view.getByLabelText("想请助手做什么"), { target: { value: "本次提问" } });
      const click = (name: string) => fireEvent.click(view.getByRole("button", { name }));
      click("核对授权");
      await next.answer();
      expect(request).toHaveBeenCalledTimes(3);
      expect(view.queryByRole("button", { name: /交给|确认授权/u })).toBeNull();
      if (action === "返回修改") click("返回修改");
      if (action === "退出登录") owner.abort();
      await act(async () => {
        resolve({ data: previous });
        await delayed;
      });
      expect(submit).not.toHaveBeenCalled();
      if (action === "完成核对") {
        expect(view.getByText("当前授权给外部助手 · Codex · 写作电脑")).toBeTruthy();
        expect(view.getByText(/上一次授权的 Codex 将无法继续读取或交稿/u)).toBeTruthy();
        click("交给 Codex");
        expect(submit.mock.calls[0]?.[0]).toMatchObject({
          session_id: next.detail.session_id,
          expected_grant_id: old
        });
      } else {
        expect(view.queryByRole("button", { name: /交给|确认授权/u })).toBeNull();
        expect(view.queryByText(/写作电脑/u)).toBeNull();
      }
    } finally {
      view.unmount();
    }
  }
);
