// @vitest-environment jsdom

/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：在真实章节槽位检查版本选择、失效、截断导出及错误恢复。
 */

import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { QueryClientProvider } from "@tanstack/react-query";
import { createElement } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { qk } from "../../apps/web/src/api/query-keys.ts";
import { createAppQueryClient } from "../../apps/web/src/api/query-policy.ts";
import { VersionPanel } from "../../apps/web/src/features/versions/version-panel.tsx";
import { diffText } from "../../apps/web/src/features/versions/version-evidence.tsx";
import { CopyText } from "../../apps/web/src/features/versions/copy-text.tsx";
import { openVersionText, mountChapterWorkspace, setupChapterBrowser } from "../helpers/chapter-workspace.ts";
import {
  CHAPTER,
  SHA,
  EVENT,
  OTHER,
  PROJECT,
  writerChapter,
  writerReviewed,
  writerRule
} from "../helpers/writer-fixture.ts";
import { planReply, writerJson, writerFailure, writerFetch } from "../helpers/writer-stream.ts";
import {
  latest,
  revision,
  initial,
  historyReply,
  versionBody,
  difference,
  BASE,
  OLDER,
  CURSOR,
  delayedVersion
} from "../helpers/versions.ts";
vi.mock("../../apps/web/src/features/auth/provider.tsx", () => ({
  useAuthSession: () => ({
    registerMemoryConsumer: () => () => undefined,
    state: { kind: "authenticated", session: { user: { timezone: "Asia/Shanghai" } } }
  })
}));
setupChapterBrowser();
const api = "/api/v1/chapters/" + CHAPTER;
const button = (name: string): HTMLElement => screen.getByRole("button", { name });
const open = async () => {
  fireEvent.click(await screen.findByRole("button", { name: "查看版本历史" }));
};
const select = (name: string, value: string): void => {
  fireEvent.change(screen.getByRole("combobox", { name }), { target: { value } });
};
const choose = async (sha: string) => {
  await openVersionText(sha);
};
const readOnly = (serve: (url: string) => Response | Promise<Response>) =>
  mountChapterWorkspace((path) => {
    if (path.includes("/versions") || path.includes("/diff?")) return serve(path);
    if (path.endsWith("/plan")) return planReply(writerRule());
    return writerJson(writerChapter({ ...(path.includes(OTHER) ? { id: OTHER, title: "另一章" } : {}) }));
  });
const originalClipboard = Object.getOwnPropertyDescriptor(navigator, "clipboard");
afterEach(() => {
  if (originalClipboard) Object.defineProperty(navigator, "clipboard", originalClipboard);
  else Reflect.deleteProperty(navigator, "clipboard");
});
describe("#215 版本工作台", () => {
  it("保留作者备注，详情不显示内部标记，按需复制完整记录，同秒的不同版本也能分别选择", async () => {
    const generated = {
      ...initial,
      message: "[writer] draft: chapter 1\n\nNM-Task-Id: " + OTHER + "\nNM-Content-SHA256: " + "a".repeat(64)
    };
    const note = { ...revision, message: "[author] edit: 灯下初见" };
    const earlier = { ...note, sha: SHA, message: "[author] edit: Manual edit at 16:20" };
    await readOnly(() => historyReply([note, earlier, generated]));
    await open();
    const list = within(await screen.findByRole("list", { name: "版本列表" }));
    expect(list.getByText("灯下初见")).toBeVisible();
    expect(list.getByText(OLDER)).not.toBeVisible();
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
    const detail = list.getByText(OLDER).closest("details");
    if (!detail) throw new Error("版本详情缺少编号");
    for (const summary of list.getAllByText("版本详情")) fireEvent.click(summary);
    expect(list.queryByText(/NM-Task-Id|NM-Content-SHA256|\[author\]|\[writer\]|Manual edit/u)).toBeNull();
    const names = list
      .getAllByRole("button", { name: /^查看正文/u })
      .map((button) => button.getAttribute("aria-label"));
    expect(new Set(names).size).toBe(3);
    expect(names.join(" ")).not.toMatch(/[0-9a-f]{40}/u);
    expect(writeText).not.toHaveBeenCalled();
    fireEvent.click(within(detail).getByRole("button", { name: "复制原始记录" }));
    expect(writeText).toHaveBeenCalledWith(generated.message);
    expect(list.getByText(OLDER)).toBeVisible();
    const choices = within(screen.getByRole("combobox", { name: "起点版本" })).getAllByRole("option");
    const labels = choices.map((option) => option.textContent);
    expect(new Set(labels).size).toBe(4);
    expect(labels.join(" ")).not.toMatch(/NM-Task-Id|\[author\]|Manual edit|[a-f0-9]{40}/u);
    select("起点版本", BASE);
    select("终点版本", SHA);
    expect(screen.getByLabelText("已选择的版本方向").textContent).toBe(BASE + " → " + SHA);
  });

  it("只精简相符的差异头，保留正文里的三连号、空行和未换行提示，可切换回原文", async () => {
    const raw =
      "====\n--- " +
      BASE +
      "\n+++ " +
      SHA +
      "\n@@ -1,2 +1,2 @@\n----\n++++\n \n\\ No newline at end of file\n";
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
    const diff = { ...difference(BASE, SHA), diff_unified: raw };
    await readOnly((path) => (path.includes("/diff?") ? writerJson(diff) : historyReply([latest, revision])));
    await open();
    await screen.findByText(latest.message);
    select("起点版本", BASE);
    select("终点版本", SHA);
    fireEvent.click(button("查看差异"));
    const view = await screen.findByRole("region", { name: "历史版本差异" });
    const body = view.querySelector("pre");
    expect(body?.textContent).not.toContain(SHA);
    expect(body?.textContent).toContain("----\n++++\n \n");
    expect(body?.textContent).toContain("末尾没有换行");
    fireEvent.click(button("复制差异"));
    expect(writeText).toHaveBeenLastCalledWith(body?.textContent);
    fireEvent.click(button("查看原始差异"));
    expect(view.querySelector("pre")?.textContent).toBe(raw);
    expect(diffText(diff)).toContain(raw);
    fireEvent.click(button("复制原始差异"));
    expect(writeText).toHaveBeenLastCalledWith(diffText(diff));
    fireEvent.click(button("返回正文变化"));
    expect(button("导出差异")).toBeVisible();
  });
  it("无法匹配版本方向时不直接铺开原始差异，仍允许主动查看原文", async () => {
    const diff = { ...difference(), diff_unified: difference(SHA, BASE).diff_unified };
    await readOnly((path) => (path.includes("/diff?") ? writerJson(diff) : historyReply([latest, revision])));
    await open();
    await screen.findByText(latest.message);
    select("起点版本", BASE);
    select("终点版本", SHA);
    fireEvent.click(button("查看差异"));
    const view = await screen.findByRole("region", { name: "历史版本差异" });
    expect(view.querySelector("pre")).toBeNull();
    expect(within(view).getByText(/暂时无法显示正文变化/u)).toBeVisible();
    fireEvent.click(button("查看原始差异"));
    expect(view.querySelector("pre")?.textContent).toBe(diff.diff_unified);
  });
  it("截断正文的选区标注不泄露邻区，导出失败回收地址且报告失败", async () => {
    await readOnly((path) =>
      path.includes("/diff?") ? writerJson(difference(BASE, SHA, true)) : historyReply([latest, revision])
    );
    await open();
    await screen.findByText(latest.message);
    select("起点版本", BASE);
    select("终点版本", SHA);
    fireEvent.click(button("查看差异"));
    const target = (await screen.findByRole("region", { name: "历史版本差异" })).querySelector("pre");
    if (!target) throw Error("缺少差异");
    const clipboardData = { setData: vi.fn() };
    const range = document.createRange();
    const selection = window.getSelection();
    if (!selection) throw Error("选区不可用");
    range.selectNodeContents(target);
    selection.removeAllRanges();
    selection.addRange(range);
    expect(fireEvent.copy(target, { clipboardData })).toBe(false);
    expect(clipboardData.setData).toHaveBeenCalledWith(
      "text/plain",
      "【对比不完整，差异已截断】\n" + target.textContent
    );
    selection.selectAllChildren(document.body);
    expect(fireEvent.copy(target, { clipboardData })).toBe(false);
    expect(clipboardData.setData).toHaveBeenCalledTimes(1);
    selection.removeAllRanges();
    const release = vi.fn();
    const anchor = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {
      throw Error("private");
    });
    vi.stubGlobal(
      "URL",
      class extends URL {
        static override createObjectURL = () => "blob:test";
        static override revokeObjectURL = release;
      }
    );
    try {
      fireEvent.click(button("导出不完整差异"));
      expect(release).toHaveBeenCalledWith("blob:test");
      expect(anchor).toHaveBeenCalledTimes(1);
      expect(screen.getByText("未能导出，请复制差异。")).toBeTruthy();
      expect(document.body.textContent).not.toContain("private");
    } finally {
      anchor.mockRestore();
      vi.unstubAllGlobals();
    }
  });
  it("实际路由按需加载多页，在同章来回读，反转方向和刷新都有正确的 SHA，截断复制保留标注", async () => {
    const writeText = vi.fn(() => Promise.resolve());
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
    const app = await readOnly((path) => {
      if (path.includes("/diff?"))
        return writerJson(
          path.includes("base=" + BASE) ? difference(BASE, SHA, true) : difference(SHA, BASE)
        );
      if (path.includes("/versions/"))
        return writerJson(versionBody(path.endsWith(BASE) ? revision : latest));
      return path.includes("cursor=")
        ? historyReply([initial], CURSOR)
        : historyReply([latest, revision], null, CURSOR);
    });
    await screen.findByRole("heading", { name: "版本历史" });
    expect(app.requests.some((r) => r.path.includes("/versions"))).toBe(false);
    await open();
    fireEvent.click(await screen.findByRole("button", { name: "加载更多版本" }));
    await screen.findByText(initial.message);
    expect(screen.getByText("2026-12-14 01:23:45").getAttribute("datetime")).toBe(latest.created_at);
    for (const value of ["AI 起草", "作者保存", "恢复旧版", "作者编号 · 未记录", "作者编号 · " + OTHER]) {
      expect(
        within(screen.getByRole("list", { name: "版本列表" })).getAllByText(value).length
      ).toBeGreaterThan(0);
    }
    for (const item of [latest, revision, latest]) {
      await choose(item.sha);
      const view = within(await screen.findByRole("region", { name: "历史正文" }));
      expect(view.getByText(item.sha)).toBeTruthy();
      expect(view.getByText("正文 · " + item.message)).toBeTruthy();
    }
    expect(app.requests.filter((r) => r.path.endsWith("/versions/" + SHA))).toHaveLength(1);
    expect(button("查看差异").hasAttribute("disabled")).toBe(true);
    select("起点版本", BASE);
    select("终点版本", BASE);
    expect(screen.getByText("请选择两个不同的版本。")).toBeTruthy();
    select("终点版本", SHA);
    expect(screen.getByLabelText("已选择的版本方向").textContent).toBe(BASE + " → " + SHA);
    fireEvent.click(button("查看差异"));
    const history = within(await screen.findByRole("region", { name: "历史版本差异" }));
    expect(history.getByRole("alert").textContent).toContain("只显示了部分改动");
    expect(history.getByText("新增 31 行 · 删除 17 行")).toBeTruthy();
    const partial = diffText(difference(BASE, SHA, true));
    expect(partial).toContain("不完整");
    expect(partial).toContain(BASE + " → " + SHA);
    fireEvent.click(button("复制不完整差异"));
    await screen.findByText("已复制不完整差异");
    expect(writeText).toHaveBeenCalledWith(
      "【对比不完整，差异已截断】\n起点第 1 行 → 终点第 1 行\n-灯\n+舟\n"
    );
    fireEvent.click(button("查看原始差异"));
    fireEvent.click(button("复制不完整的原始差异"));
    expect(writeText).toHaveBeenCalledWith(partial);
    fireEvent.click(button("交换方向"));
    await screen.findByRole("button", { name: "复制差异" });
    expect(screen.queryByText(/不完整/u)).toBeNull();
    expect(screen.getByText(SHA + " → " + BASE)).toBeTruthy();
    expect(app.requests.filter((r) => r.path.includes("/diff?")).map((r) => r.path)).toEqual([
      api + "/diff?base=" + BASE + "&head=" + SHA,
      api + "/diff?base=" + SHA + "&head=" + BASE
    ]);
    select("终点版本", OLDER);
    expect(screen.queryByRole("region", { name: "历史版本差异" })).toBeNull();
    fireEvent.click(button("刷新版本"));
    await waitFor(() => {
      expect(app.requests.filter((r) => r.path.includes("/versions?"))).toHaveLength(4);
    });
    fireEvent.click(button("收起版本历史"));
    await open();
    await choose(SHA);
    await screen.findByText("正文 · " + latest.message);
    expect(app.requests.filter((r) => r.path.endsWith("/versions/" + SHA))).toHaveLength(1);
    await app.navigate(OTHER);
    await screen.findByText("另一章");
    expect(screen.queryByText("正文 · " + latest.message)).toBeNull();
    expect(app.requests.every((r) => r.init.method === "GET")).toBe(true);
  });
  it("先展开慢列表和正文，切换后前一份忽略 abort 也不能复活", async () => {
    const page = delayedVersion(),
      slow = delayedVersion();
    const app = await readOnly((url) =>
      url.includes("limit=")
        ? page.promise
        : url.endsWith(SHA)
          ? slow.promise
          : writerJson(versionBody(revision))
    );
    await open();
    expect(await screen.findByText("正在加载版本列表")).toBeTruthy();
    page.resolve(historyReply());
    await choose(SHA);
    await screen.findByText("正在加载版本正文");
    await choose(BASE);
    await screen.findByText("正文 · " + revision.message);
    await act(async () => {
      slow.resolve(writerJson(versionBody()));
      await slow.promise;
    });
    expect(screen.queryByText("正文 · " + latest.message)).toBeNull();
    expect(app.requests.find((r) => r.path.endsWith("/versions/" + SHA))?.init.signal?.aborted).toBe(true);
  });
  it.each([
    [404, "gitea.version_not_found", "找不到版本正文"],
    [503, "gitea.unavailable", "版本正文读取失败"]
  ] as const)("错误 %i 清空旧正文并可显式重试", async (status, code, title) => {
    let fail = true;
    await readOnly((path) =>
      path.includes("limit=")
        ? historyReply()
        : path.endsWith(BASE)
          ? writerJson(versionBody(revision))
          : fail
            ? writerFailure(code, status)
            : writerJson(versionBody())
    );
    await open();
    await choose(BASE);
    await screen.findByText("正文 · " + revision.message);
    await choose(SHA);
    await screen.findByText(title);
    expect(screen.queryByText("正文 · " + revision.message)).toBeNull();
    fail = false;
    fireEvent.click(button("刷新"));
    expect(await screen.findByText("正文 · " + latest.message)).toBeTruthy();
  });
  it.each([
    { data: [] },
    { data: [{ ...latest, source: "unknown" }] },
    { data: [{ ...latest, chapter_id: OTHER }] }
  ])("空页或错误资源下没有版本动作 %#", async ({ data }) => {
    await readOnly(() => historyReply(data));
    await open();
    expect(
      await screen.findByText(data.length ? /版本(列表读取失败|信息不一致)/u : "暂无历史版本")
    ).toBeTruthy();
    expect(screen.queryByRole("button", { name: /查看正文|查看差异/u })).toBeNull();
  });
  it("只有当前列表中用户选中的 SHA 加载成功后，才向回退模块提供同一版本", async () => {
    const client = createAppQueryClient("browser");
    const selected = vi.fn(() => createElement("button", null, "对目标操作"));
    const requests = writerFetch((url) =>
      url.includes("/versions?") ? historyReply() : writerJson(versionBody())
    );
    vi.stubGlobal("fetch", requests.fetcher);
    const mount = (interactive = true) =>
      createElement(
        QueryClientProvider,
        { client },
        createElement(VersionPanel, {
          projectId: PROJECT,
          chapter: writerReviewed(),
          interactive,
          action: selected
        })
      );
    try {
      const view = render(mount());
      await open();
      await screen.findByText("当前正式版");
      expect(selected).not.toHaveBeenCalled();
      await choose(BASE);
      await screen.findByText("版本信息不一致");
      expect(selected).not.toHaveBeenCalled();
      await choose(SHA);
      expect(await screen.findByText("对目标操作")).toBeTruthy();
      expect(selected).toHaveBeenLastCalledWith(versionBody());
      view.rerender(mount(false));
      expect(screen.queryByText("对目标操作")).toBeNull();
      view.rerender(mount());
      act(() => {
        client.setQueryData(qk.chapterVersionContent(CHAPTER, SHA), { ...versionBody(), chapter_id: EVENT });
      });
      await waitFor(() => {
        expect(screen.queryByText("对目标操作")).toBeNull();
      });
      expect(screen.queryByText("正文 · " + latest.message)).toBeNull();
      view.unmount();
    } finally {
      client.clear();
    }
  });
  it("响应的 UUID 大小写等价时仍使用路由的规范身份", async () => {
    const app = await mountChapterWorkspace((path) =>
      path.includes("/versions")
        ? historyReply()
        : path.endsWith("/plan")
          ? planReply(writerRule())
          : writerJson(writerChapter({ id: CHAPTER.toUpperCase() }))
    );
    await open();
    expect(await screen.findByText(latest.message)).toBeTruthy();
    expect(app.requests.filter((r) => r.path === api + "/versions?limit=20")).toHaveLength(1);
  });
  it("剪贴板回执属于发起时的输入，失败不报成功", async () => {
    const pending = delayedVersion();
    const writeText = vi.fn(() => pending.promise);
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
    const buttonFor = (text: string) => createElement(CopyText, { text, label: "复制内容" });
    const view = render(buttonFor("旧选择"));
    fireEvent.click(button("复制内容"));
    view.rerender(buttonFor("新选择"));
    await act(async () => {
      pending.resolve(writerJson({}));
      await pending.promise;
    });
    expect(screen.queryByText("已复制")).toBeNull();
    writeText.mockRejectedValueOnce(new Error("拒绝"));
    fireEvent.click(button("复制内容"));
    await screen.findByText(/无法复制/u);
    expect(writeText.mock.calls).toEqual([["旧选择"], ["新选择"]]);
  });
});
