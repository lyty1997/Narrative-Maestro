// @vitest-environment jsdom

/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：以 HTTP 反例验证意图冲突、未知结果、确认读回和旧命令的边界。
 */

import { AuthorIntentListSchema } from "@narrative-maestro/shared";
import { act, fireEvent, screen, waitFor } from "@testing-library/react";
import { describe, it, expect, vi } from "vitest";
import { qk } from "../../apps/web/src/api/query-keys.ts";
import { delayedRead } from "../helpers/browser-chapter-locks.ts";
import { pageReply } from "../helpers/chapter-workspace.ts";
import { editorAuth, setupEditorRoute, click, button, source, change } from "../helpers/editor-session.ts";
import { PROJECT, OTHER, EVENT, TASK, writerRule } from "../helpers/writer-fixture.ts";
import { writerFailure, writerJson } from "../helpers/writer-stream.ts";
import {
  intentFixture,
  localText,
  alternate,
  prior,
  hook,
  summary,
  fill,
  outline,
  panel,
  saveIntent,
  updated,
  ruleWith,
  conflict,
  title
} from "../helpers/intent-sidebar.ts";
vi.mock("../../apps/web/src/features/auth/provider.tsx", () => ({ useAuthSession: () => editorAuth }));
setupEditorRoute();
function retained(): void {
  expect(summary()).toHaveValue(localText);
  expect(button("保存版本")).toBeDisabled();
  expect(button("丢弃")).toBeDisabled();
  expect(panel().queryByText(updated)).toBeNull();
}
const unresolved = "重新核对意图";
const retry = "核对后再次保存意图";

describe("#188 冻结意图与手工重做", () => {
  it.each(["409", "未知后服务端已变"] as const)("%s 只允许从冲突证据加载服务端版本", async (why) => {
    const t = intentFixture();
    const app = await t.start();
    const key = qk.rules(PROJECT);
    app.client.setQueryData(key, { pages: [], pageParams: [] });
    await click("查看源码");
    change("保留本页正文。");
    const copy = vi.fn(() => Promise.resolve());
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText: copy } });
    try {
      const old = button(saveIntent);
      t.patch.mockImplementationOnce(() => {
        t.f.rule = ruleWith(alternate);
        if (why === "409") return conflict(t.f.rule);
        throw new Error("请求中断");
      });
      await click(saveIntent);
      const dialog = await screen.findByRole("dialog", { name: "Rule 已发生版本冲突" });
      expect(dialog).toHaveTextContent(localText);
      expect(dialog).toHaveTextContent(alternate);
      await click("复制本地值");
      await waitFor(() => {
        expect(copy).toHaveBeenCalledWith(expect.stringContaining(localText));
      });
      await click("稍后处理");
      retained();
      expect(source()).toHaveValue("保留本页正文。");
      expect(summary()).toBeDisabled();
      const first = button("查看 Rule 冲突");
      fireEvent.click(old);
      fireEvent.submit(panel().getByRole("form"));
      fireEvent.click(first);
      await click("加载服务端版本");
      await waitFor(() => {
        expect(summary()).toHaveValue(alternate);
      });
      expect(app.client.getQueryState(key)?.isInvalidated).toBe(false);
      expect(t.patches).toHaveLength(1);
      expect(button(saveIntent)).toBeDisabled();
      expect(button("保存版本")).toBeEnabled();
      expect(panel().getByText(/当前规则第 8 版/u)).toBeVisible();
      fill(summary(), localText);
      await click(saveIntent);
      await panel().findByText(updated);
      expect(t.patches.map((p) => p.body.revision)).toEqual([7, 8]);
      expect(t.patches[1]?.body.hook_design?.["author_intents"]).toEqual([{ ...prior, summary: localText }]);
      expect(app.client.getQueryState(key)?.isInvalidated).toBe(true);
      expect(t.writes).toEqual([]);
    } finally {
      Reflect.deleteProperty(navigator, "clipboard");
    }
  });
  it.each(["409 错章", "未知后同版异文", "规则消失", "非法回执后错项"] as const)(
    "%s 失去身份校验只能保留待核实的表单",
    async (why) => {
      const t = intentFixture();
      await t.start();
      t.patch.mockImplementationOnce(() => {
        if (why === "409 错章") return conflict(writerRule({ chapter_number: 5, revision: 9 }));
        t.f.rule =
          why === "规则消失"
            ? null
            : why === "未知后同版异文"
              ? ruleWith(alternate, 7)
              : writerRule({ id: OTHER, revision: 8 });
        if (why === "非法回执后错项") return writerJson({ id: OTHER });
        throw new Error("网络错误");
      });
      await click(saveIntent);
      await panel().findByText(/已停止保存/u);
      retained();
      expect(summary()).toBeDisabled();
      expect(t.patches).toHaveLength(1);
      expect(screen.queryByRole("button", { name: retry })).toBeNull();
      expect(screen.queryByRole("dialog")).toBeNull();
    }
  );
  it("提交前后不能换代误写，双击和未推进的对账都不自动重试", async () => {
    const t = intentFixture();
    await t.start();
    const waiting = delayedRead<Response>();
    t.patch.mockImplementationOnce(() => waiting.promise);
    const form = panel().getByRole("form");
    try {
      fireEvent.submit(form);
      fireEvent.submit(form);
      await waitFor(() => {
        expect(t.patches).toHaveLength(1);
      });
      retained();
      expect(summary()).toBeDisabled();
    } finally {
      await act(async () => {
        waiting.resolve(writerFailure("system.dependency_unavailable", 503));
        await waiting.promise;
      });
    }
    await screen.findByRole("button", { name: retry });
    retained();
    expect(panel().queryByText(/可选择是否重审/u)).toBeNull();
    await click(unresolved);
    await screen.findByRole("button", { name: retry });
    expect(t.patches).toHaveLength(1);
    await click(title);
    expect(button("保存版本")).toBeDisabled();
    await click(title);
    retained();
    await click(retry);
    await panel().findByText(updated);
    expect(t.patches).toHaveLength(2);
    expect(t.patches[0]?.body).toEqual(t.patches[1]?.body);
    expect(t.patches[0]?.headers.get("x-trace-id")).not.toBe(t.patches[1]?.headers.get("x-trace-id"));
    expect(button("保存版本")).toBeEnabled();
  });
  it("同版未知结果同时给出已核实的旧简述和本次提交，只有本人明确决定才重试", async () => {
    const t = intentFixture();
    t.f.rule = ruleWith(alternate, 7);
    await t.open();
    fill(summary(), localText);
    t.patch.mockRejectedValueOnce(new Error("未收到响应"));
    await click(saveIntent);
    const previous = await panel().findByRole("region", { name: "服务端意图对账" });
    expect(previous).toHaveTextContent(alternate);
    expect(previous).not.toHaveTextContent(localText);
    retained();
    expect(t.patches).toHaveLength(1);
    expect(t.patches[0]?.body.hook_design?.["author_intents"]).toEqual([{ ...prior, summary: localText }]);
    await click(retry);
    await panel().findByText(updated);
    expect(t.patches).toHaveLength(2);
    expect(t.patches[1]?.body).toEqual(t.patches[0]?.body);
    expect(panel().queryByRole("region", { name: "服务端意图对账" })).toBeNull();
  });

  it("实际已提交但未收到回执，以推进后的完整权威规则结束对账", async () => {
    const t = intentFixture();
    const app = await t.start();
    const key = qk.rules(PROJECT);
    app.client.setQueryData(key, { pages: [], pageParams: [] });
    t.patch.mockImplementationOnce((body) => {
      t.commit(body);
      throw new Error("响应丢失");
    });
    await click(saveIntent);
    await panel().findByText(updated);
    expect(t.patches).toHaveLength(1);
    expect(app.client.getQueryState(key)?.isInvalidated).toBe(true);
    expect(button("保存版本")).toBeEnabled();
    expect(summary()).toHaveValue(localText);
    expect(panel().getByText(/当前规则第 8 版/u)).toBeVisible();
  });
  it.each(["对账未达", "提交后读回失败"] as const)("%s 时只允许明确补读，保留本机输入", async (why) => {
    const t = intentFixture();
    await t.start();
    t.patch.mockImplementationOnce((body) => {
      const reply = t.commit(body);
      t.rules.mockImplementation(() => writerFailure("request.validation_failed", 400));
      if (why === "对账未达") throw new Error("中断");
      return reply;
    });
    await click(saveIntent);
    if (why === "对账未达") await screen.findByRole("button", { name: unresolved });
    else await panel().findByText(/保存已获确认/u);
    retained();
    expect(screen.queryByRole("button", { name: retry })).toBeNull();
    t.rules.mockImplementation(() => pageReply([t.f.rule]));
    await click(why === "对账未达" ? unresolved : "重新读取规则");
    await panel().findByText(updated);
    expect(button("保存版本")).toBeEnabled();
    expect(t.patches).toHaveLength(1);
  });
  it.each(["同版异文", "同版异 ID", "过期版"] as const)(
    "提交成功但列表读回%s 仍不上报成功，明确刷新后对齐",
    async (why) => {
      const t = intentFixture();
      await t.start();
      t.rules.mockImplementationOnce(() => {
        if (why === "过期版") return pageReply([writerRule({ hook_design: hook })]);
        const [actual] = AuthorIntentListSchema.parse(t.f.rule?.hook_design["author_intents"]);
        if (!actual) throw Error("缺少保存后的意图");
        const divergent = why === "同版异文" ? { ...actual, summary: alternate } : { ...actual, id: EVENT };
        return pageReply([{ ...t.f.rule, hook_design: { ...hook, author_intents: [divergent] } }]);
      });
      await click(saveIntent);
      await panel().findByText(/尚未核实规则列表/u);
      retained();
      expect(summary()).toBeDisabled();
      await click("重新读取规则");
      await panel().findByText(updated);
      expect(button("保存版本")).toBeEnabled();
      expect(t.patches).toHaveLength(1);
    }
  );
  it("手工读取已有更新不清本地，只能加载当前规则后重新编辑", async () => {
    const t = intentFixture();
    await t.start();
    t.f.rule = ruleWith(alternate);
    await click("重新读取规则");
    await panel().findByText(/仍保留第 7 版/u);
    retained();
    expect(button(saveIntent)).toBeDisabled();
    await click("放弃本地修改并加载当前规则");
    expect(summary()).toHaveValue(alternate);
    expect(t.patches).toHaveLength(0);
    expect(button("保存版本")).toBeEnabled();
  });
  it.each(["422", "关联已删除"] as const)("%s 后保留作者输入，纠正后才能保存", async (why) => {
    const t = intentFixture();
    await t.start();
    fill(outline(), TASK);
    t.patch.mockImplementationOnce(() =>
      why === "422"
        ? writerFailure("review.intent_requires_review", 422)
        : writerFailure("outline.not_found", 404)
    );
    await click(saveIntent);
    await waitFor(() => {
      expect(panel().getByRole("alert")).toBeVisible();
    });
    retained();
    expect(outline()).toHaveValue(TASK);
    if (why === "关联已删除") {
      t.outlineRead.mockImplementation(() => writerJson({ project_id: PROJECT, nodes: [] }));
      await click("重新读取大纲");
      await panel().findByText(/不在本项目当前大纲中/u);
      expect(button(saveIntent)).toBeDisabled();
      fill(outline(), "");
    } else fill(summary(), "修改后");
    await click(saveIntent);
    await panel().findByText(updated);
    expect(t.patches.map((v) => v.body.revision)).toEqual([7, 7]);
    expect(t.patches[1]?.body.hook_design).not.toMatchObject({ author_intents: [{ id: EVENT }] });
  });
});

describe("#188 规则与大纲的在途交接", () => {
  it("未知结果复查时原关联已不存在，不能再开放原样重发", async () => {
    const t = intentFixture();
    const app = await t.start();
    fill(outline(), TASK);
    t.patch.mockRejectedValueOnce(new Error("无回执"));
    await click(saveIntent);
    await screen.findByRole("button", { name: retry });
    t.outlineRead.mockImplementation(() => writerJson({ project_id: PROJECT, nodes: [] }));
    await act(async () => {
      await app.client.invalidateQueries({ queryKey: qk.outlineTree(PROJECT) });
    });
    await panel().findByText(/不在本项目当前大纲中/u);
    expect(button(retry)).toBeDisabled();
    fireEvent.click(button(retry));
    expect(screen.getByRole("button", { name: unresolved })).toBeEnabled();
    retained();
    expect(t.patches).toHaveLength(1);
  });
  it("正文同步刷新章节时，正在填写的意图可续写，仍不能发出规则保存", async () => {
    const t = intentFixture();
    await t.start();
    await click("查看源码");
    const content = "请在本页核对正文。";
    const original = t.metadata.getMockImplementation();
    if (!original) throw Error("缺少原元数据读取");
    const wait = delayedRead<Response>();
    t.metadata.mockImplementationOnce(() => wait.promise);
    const edited = "同步期间继续输入。";
    vi.useFakeTimers();
    try {
      change(content);
      summary().focus();
      await act(async () => {
        await vi.advanceTimersByTimeAsync(5005);
      });
      expect(t.save).toHaveBeenCalledOnce();
      expect(t.f.draft.draft_content_temp).toBe(content);
      expect(button(saveIntent)).toBeDisabled();
      expect(summary()).toBeEnabled();
      fill(summary(), edited);
      expect(summary()).toHaveValue(edited);
      fireEvent.submit(panel().getByRole("form"));
      expect(t.patches).toHaveLength(0);
    } finally {
      await act(async () => {
        wait.resolve(await original());
        await vi.advanceTimersByTimeAsync(100);
      });
      vi.useRealTimers();
    }
    expect(summary()).toHaveFocus();
    expect(summary()).toHaveValue(edited);
    await waitFor(() => {
      expect(button(saveIntent)).toBeEnabled();
    });
    expect(button("保存版本")).toBeDisabled();
    await click(saveIntent);
    await panel().findByText(updated);
    expect(t.patches[0]?.body.hook_design?.["author_intents"]).toMatchObject([{ summary: edited }]);
  });
  it.each(["metadata", "chapter", "read"] as const)(
    "正文同步阻塞在 %s 回读时保留编辑焦点并按新版本保存",
    async (which) => {
      const t = intentFixture();
      await t.open();
      await click("查看源码");
      const content = "正文首段。";
      const both = content + "作者没有停笔。";
      const original = t[which].getMockImplementation();
      if (!original) throw Error("未准备回读");
      const wait = delayedRead<Response>();
      t[which].mockImplementationOnce(() => wait.promise);
      const before = t.f.draft.draft_revision;
      vi.useFakeTimers();
      try {
        change(content);
        source().focus();
        await act(async () => {
          await vi.advanceTimersByTimeAsync(5005);
        });
        expect(t.save).toHaveBeenCalledOnce();
        expect(button("保存版本")).toBeDisabled();
        expect(button("丢弃")).toBeDisabled();
        expect(source().closest("[inert]")).toBeNull();
        expect(source()).toHaveFocus();
        change(both);
        expect(source()).toHaveValue(both);
        expect(t.f.draft.draft_content_temp).toBe(content);
        expect(t.save).toHaveBeenCalledOnce();
      } finally {
        await act(async () => {
          wait.resolve(await original());
          await vi.advanceTimersByTimeAsync(5200);
        });
        vi.useRealTimers();
      }
      expect(source()).toHaveValue(both);
      expect(source()).toHaveFocus();
      expect(t.save).toHaveBeenCalledTimes(2);
      expect(t.f.draft).toMatchObject({ draft_revision: before + 2, draft_content_temp: both });
      expect(t.patches).toHaveLength(0);
      expect(button("保存版本")).toBeEnabled();
    }
  );
  it("规则内容规范化后未变时不宣称版本已经更新", async () => {
    const t = intentFixture();
    t.f.rule = ruleWith("一致的意图。", 7);
    await t.open();
    fill(summary(), "  一致的意图。  ");
    await click(saveIntent);
    await waitFor(() => {
      expect(t.patches).toHaveLength(1);
    });
    await waitFor(() => {
      expect(button("保存版本")).toBeEnabled();
    });
    expect(t.patches[0]?.body).toEqual({ revision: 7 });
    expect(panel().queryByText(updated)).toBeNull();
    expect(panel().getByText(/意图未变化/u)).toBeVisible();
    expect(summary()).toHaveValue("一致的意图。");
  });
});
