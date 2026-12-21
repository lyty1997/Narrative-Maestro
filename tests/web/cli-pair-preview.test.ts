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
    input("配对码", "A".repeat(43));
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
    input("配对码", "B".repeat(42) + "A");
    click("核对授权");
    await next.answer();
    expect(view.getByText(/新设备/u)).toBeTruthy();
    await first.answer();
    expect(view.queryByText(/旧设备/u)).toBeNull();
    expect(submit).not.toHaveBeenCalled();
    click("确认授权");
    expect(submit).toHaveBeenCalledExactlyOnceWith({
      pair_code: "B".repeat(42) + "A",
      session_id: next.detail.session_id,
      materials: [],
      allow: [],
      question: "本次提问"
    });
  } finally {
    view.unmount();
  }
});
