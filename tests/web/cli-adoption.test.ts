// @vitest-environment jsdom

/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：核实候选晚到、换选和翻页不影响作者当前选择。
 */

import { createElement } from "react";
import { QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render } from "@testing-library/react";
import { beforeEach, afterEach, expect, it, vi } from "vitest";
import {
  createUuidV7 as uuid,
  type CliContributionReceipt,
  type CliContributionDetail
} from "@narrative-maestro/shared";
import { LocalCliContext } from "../../apps/web/src/features/cli/local-context.ts";
import { createAppQueryClient } from "../../apps/web/src/api/query-policy.ts";
import { qk } from "../../apps/web/src/api/query-keys.ts";
import { contributionDetail, contributionPage } from "../../apps/web/src/features/cli/history-api.ts";
import { DraftProposals } from "../../apps/web/src/features/editor/draft-proposals.tsx";
import { blocked, DraftFixture } from "../helpers/draft-sync.ts";
import { draftSamples as d } from "../helpers/draft-fixture.ts";
import { partition } from "../helpers/local-drafts.ts";
vi.mock("../../apps/web/src/features/cli/history-api.ts", () => ({
  contributionPage: vi.fn(),
  contributionDetail: vi.fn()
}));
const list = vi.mocked(contributionPage);
const detail = vi.mocked(contributionDetail);
const a = "外部助手的候选稿";
function received(kind: CliContributionReceipt["kind"] = "draft"): CliContributionReceipt {
  return {
    kind,
    project_id: partition.projectId,
    chapter_id: partition.chapterId,
    basis_id: uuid(),
    created_at: new Date().toISOString(),
    operation_id: uuid(),
    contribution_id: uuid(),
    source: "external_cli"
  };
}
function reply(row: CliContributionReceipt, text: string, stale = false): CliContributionDetail {
  return { ...row, text, question: "另一稿", materials: [], stale };
}
let f: DraftFixture;
let client: ReturnType<typeof createAppQueryClient>;
beforeEach(() => {
  client = createAppQueryClient("browser");
  client.setQueryData(qk.directorWorkspaceMessages(partition.projectId), {
    pages: [{ items: [], cursor: null, next_cursor: null }],
    pageParams: [null]
  });
  f = new DraftFixture();
});
afterEach(() => {
  f.close();
  client.clear();
  vi.resetAllMocks();
});
async function open(enabled = true) {
  const sync = await f.open(d.known);
  const panel = () =>
    createElement(
      LocalCliContext.Provider,
      { value: enabled },
      createElement(DraftProposals, {
        state: f.state,
        sync,
        writable: true,
        canWrite: () => true,
        restoreEmpty: vi.fn()
      })
    );
  const view = render(panel(), {
    wrapper: ({ children }) => createElement(QueryClientProvider, { client }, children)
  });
  return {
    ...view,
    sync,
    update: () => {
      view.rerender(panel());
    },
    click: (name: string | RegExp) => fireEvent.click(view.getByRole("button", { name }))
  };
}
it("没有开启本机协作时不显示入口，也不请求建议列表", async () => {
  const view = await open(false);
  try {
    expect(view.queryByRole("button", { name: a })).toBeNull();
    expect(list).not.toHaveBeenCalled();
  } finally {
    view.unmount();
  }
});
it("本页只有意见时能查找较早候选。先点的一份晚到不回切，关闭后无迟到正文", async () => {
  const first = { ...received(), executor: "codex" as const },
    second = { ...received(), executor: "antigravity" as const };
  list
    .mockResolvedValueOnce({ items: [received("review_note"), received("discussion")], next: "later" })
    .mockResolvedValueOnce({ items: [first, second], next: null });
  const earlier = blocked<CliContributionDetail>(),
    closing = blocked<CliContributionDetail>();
  detail
    .mockReturnValueOnce(earlier.promise)
    .mockResolvedValueOnce(reply(second, "后来选择的稿子"))
    .mockReturnValueOnce(closing.promise);
  const view = await open();
  try {
    view.click(a);
    await view.findByText(/最近的回复中没有候选稿/u);
    expect(detail).not.toHaveBeenCalled();
    view.click("查找更早的候选稿");
    await view.findByText(/^候选 2/u);
    expect(list.mock.calls[1]?.slice(0, 3)).toEqual([
      partition.projectId,
      { chapterId: partition.chapterId, operationId: null },
      "later"
    ]);
    view.click(/^候选 1/u);
    view.click(/^候选 2/u);
    await view.findByDisplayValue("后来选择的稿子");
    await act(async () => {
      earlier.finish(reply(first, "已经换走的稿子"));
      await earlier.promise;
    });
    expect(view.getByDisplayValue("后来选择的稿子")).toBeTruthy();
    const chosen = view.getByRole("region", { name: "建议稿" });
    expect(chosen.textContent).toContain("外部助手 · Antigravity");
    expect(chosen.textContent).not.toContain("Codex");
    expect(view.getByRole("button", { name: /^候选 1/u }).textContent).toContain("外部助手 · Codex");
    expect(view.getByRole("button", { name: /^候选 2/u }).textContent).toContain("后来选择的稿子");
    expect(view.getByRole("button", { name: /^候选 1/u }).textContent).not.toContain("已经换走");
    expect(view.queryByDisplayValue("已经换走的稿子")).toBeNull();
    view.click(/^候选 1/u);
    expect(view.queryByDisplayValue("后来选择的稿子")).toBeNull();
    view.click("和 Director 商量");
    expect(await view.findByLabelText(/想和 Director 商量/u)).toHaveValue("");
    await act(async () => {
      closing.finish(reply(first, "关闭了"));
      await closing.promise;
    });
    expect(view.queryByLabelText("建议正文")).toBeNull();
  } finally {
    view.unmount();
  }
});
it("取回候选期间改稿并保存，旧结果不能借用新版本号", async () => {
  const first = received(),
    later = blocked<CliContributionDetail>();
  list.mockResolvedValueOnce({ items: [first], next: null });
  detail.mockReturnValueOnce(later.promise);
  const view = await open();
  try {
    view.click(a);
    await view.findByText(/^候选 1/u);
    view.click(/^候选 1/u);
    const sync = view.sync;
    sync.change("新结局");
    await sync.force(f.edit);
    view.update();
    await act(async () => {
      later.finish(reply(first, "先前的建议"));
      await later.promise;
    });
    await view.findByDisplayValue("先前的建议");
    expect(view.getByRole("region", { name: "建议稿" }).querySelector("strong")?.textContent).toBe(
      "外部助手"
    );
    expect(view.queryByRole("button", { name: "对比原稿" })).toBeNull();
    expect(view.getByText(/当前正文会保留/u)).toBeTruthy();
    expect(f.state.edit?.content).toBe("新结局");
  } finally {
    view.unmount();
  }
});
