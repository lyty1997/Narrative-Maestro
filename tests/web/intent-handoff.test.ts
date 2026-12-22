// @vitest-environment jsdom

/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：在编辑权交接与请求出站前复核本章规则、身份及大纲引用。
 */

import { act, screen, waitFor } from "@testing-library/react";
import { describe, it, expect, vi } from "vitest";
import { qk } from "../../apps/web/src/api/query-keys.ts";
import { invalidateChapterPlans, removeRevokedChapter } from "../../apps/web/src/api/query-cache.ts";
import {
  readFreshChapterPlan,
  readCurrentChapterPlan
} from "../../apps/web/src/features/rules/chapter-plan.ts";
import { delayedRead } from "../helpers/browser-chapter-locks.ts";
import { mountChapterWorkspace } from "../helpers/chapter-workspace.ts";
import { editorAuth, setupEditorRoute, click, button, entry } from "../helpers/editor-session.ts";
import { PROJECT, CHAPTER, TASK } from "../helpers/writer-fixture.ts";
import { planReply, writerFailure, writerJson } from "../helpers/writer-stream.ts";
import {
  intentFixture,
  localText,
  alternate,
  summary,
  outline,
  fill,
  panel,
  saveIntent,
  updated,
  ruleWith,
  title
} from "../helpers/intent-sidebar.ts";
vi.mock("../../apps/web/src/features/auth/provider.tsx", () => ({ useAuthSession: () => editorAuth }));
setupEditorRoute();

it("确认关联使两端的在途和已读安排失效。旧响应、手填缓存均不能恢复写权", async () => {
  const t = intentFixture();
  const app = await t.start();
  const { client } = app;
  const current = t.f.snapshot().chapter;
  const key = qk.chapterRule(PROJECT, CHAPTER);
  const second = qk.chapterRule(PROJECT, TASK);
  const elsewhere = qk.chapterRule(TASK, CHAPTER);
  const list = qk.rules(PROJECT);
  const first = readCurrentChapterPlan(client, current);
  expect(first?.match).toBe("position");
  for (const k of [second, elsewhere, list]) client.setQueryData(k, {});
  const late = delayedRead<Response>();
  const request = vi.fn(() => late.promise);
  t.rules.mockImplementationOnce(request).mockImplementation(() => planReply(null));
  const prior = client.refetchQueries({ queryKey: key, exact: true });
  await waitFor(() => {
    expect(request).toHaveBeenCalledOnce();
  });
  await act(async () => {
    await invalidateChapterPlans(client, PROJECT);
    late.resolve(planReply(t.f.rule));
    await prior;
  });
  await waitFor(() => {
    expect(readCurrentChapterPlan(client, current)?.match).toBeNull();
  });
  expect(client.getQueryState(second)?.isInvalidated).toBe(true);
  expect(client.getQueryState(elsewhere)?.isInvalidated).toBe(false);
  expect(client.getQueryState(list)?.isInvalidated).toBe(false);
  act(() => {
    client.setQueryData(key, first);
  });
  expect(readCurrentChapterPlan(client, current)).toBeUndefined();
  expect(summary()).toHaveValue(localText);
  expect(button(saveIntent)).toBeDisabled();
  expect(t.patches).toHaveLength(0);
  removeRevokedChapter(client, CHAPTER);
  expect(client.getQueryData(key)).toBeUndefined();
  expect(client.getQueryData(second)).toBeDefined();
});

describe.each([true, false])("#188 接手后的首次权威读取 strict=%s", (strict) => {
  it.each(["有缓存", "首次读取"] as const)(
    "%s 时不能把接手前已发出的 GET 当作此次编辑的规则",
    async (state) => {
      const t = intentFixture();
      const app = await mountChapterWorkspace(t.serve, strict);
      await screen.findByRole("button", { name: entry });
      const scope = t.f.snapshot().chapter;
      const read = () => readFreshChapterPlan(app.client, scope, new AbortController().signal);
      if (state === "有缓存") await read();
      const delayed = delayedRead<Response>();
      const old = ruleWith("交接前仍未返回的内容。", 7);
      const request = vi.fn(() => delayed.promise);
      t.rules.mockImplementationOnce(request);
      const prior = read().catch(() => null);
      await waitFor(() => {
        expect(request).toHaveBeenCalledOnce();
      });
      t.f.rule = ruleWith(alternate);
      try {
        await click(entry);
        await screen.findByRole("button", { name: title });
        await click(title);
      } finally {
        await act(async () => {
          delayed.resolve(planReply(old));
          await prior;
        });
      }
      await panel().findByRole("form");
      expect(summary()).toHaveValue(alternate);
      expect(panel().getByText(/打开时为第 8 版/u)).toBeVisible();
      fill(summary(), localText);
      await click(saveIntent);
      await panel().findByText(updated);
      expect(t.patches.map((p) => p.body.revision)).toEqual([8]);
    }
  );
});

describe.each(["首次", "令牌刷新"] as const)("#188 %s 准备请求时旧表单不能复活", (when) => {
  it.each(["失锁", "大纲失效", "规则更新", "正常"] as const)("%s 时发出正确次数与原始请求", async (why) => {
    const t = intentFixture();
    const app = await t.start();
    fill(outline(), TASK);
    const again = when === "令牌刷新";
    const prepared = delayedRead<Response>();
    const original = globalThis.fetch;
    const csrf = vi.fn(() => prepared.promise);
    if (again) {
      csrf.mockResolvedValueOnce(writerJson({ csrf_token: "first" }));
      t.patch.mockImplementationOnce(() => writerFailure("auth.csrf_invalid", 403));
    }
    vi.stubGlobal("fetch", (url: string, init: RequestInit) =>
      url === "/api/auth/csrf" ? csrf() : original(url, init)
    );
    try {
      await click(saveIntent);
      await waitFor(() => {
        expect(csrf).toHaveBeenCalledTimes(again ? 2 : 1);
      });
      expect(t.patches).toHaveLength(again ? 1 : 0);
      await act(async () => {
        if (why === "失锁") t.locks.drop();
        if (why === "大纲失效")
          await app.client.invalidateQueries({ queryKey: qk.outlineTree(PROJECT), refetchType: "none" });
        if (why === "规则更新") {
          t.f.rule = ruleWith(alternate);
          await app.client.invalidateQueries({
            queryKey: qk.chapterRule(PROJECT, CHAPTER)
          });
        }
      });
    } finally {
      await act(async () => {
        prepared.resolve(writerJson({ csrf_token: "next" }));
        await prepared.promise;
      });
    }
    if (why === "正常") {
      await panel().findByText(updated);
      expect(t.patches).toHaveLength(again ? 2 : 1);
      if (again) {
        expect(t.patches[1]?.body).toEqual(t.patches[0]?.body);
        expect(t.patches[1]?.headers.get("x-trace-id")).toBe(t.patches[0]?.headers.get("x-trace-id"));
      }
      expect(t.patches.at(-1)?.headers.get("x-csrf-token")).toBe("next");
    } else {
      if (why === "失锁") expect(screen.queryByDisplayValue(localText)).toBeNull();
      else {
        await waitFor(() => {
          expect(panel().queryByText(/正在保存意图/u)).toBeNull();
        });
        expect(summary()).toHaveValue(localText);
        expect(panel().queryByText(updated)).toBeNull();
        expect(button("保存版本")).toBeDisabled();
        expect(panel().queryByText(/结果未知/u)).toBeNull();
      }
      expect(t.patches).toHaveLength(again ? 1 : 0);
    }
  });
});
