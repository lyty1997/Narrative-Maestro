// @vitest-environment jsdom

/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：验证意图侧栏的只读接手、权限撤销、会话隔离和过期回调。
 */

import { createUuidV7 } from "@narrative-maestro/shared";
import { act, fireEvent, screen, waitFor } from "@testing-library/react";
import { describe, it, expect, vi } from "vitest";
import { qk } from "../../apps/web/src/api/query-keys.ts";
import * as selections from "../../apps/web/src/features/rules/selection-session.ts";
import { rulePatchFormFromRule } from "../../apps/web/src/features/rules/patch-draft.ts";
import { delayedRead } from "../helpers/browser-chapter-locks.ts";
import { pageReply } from "../helpers/chapter-workspace.ts";
import {
  editorAuth,
  setupEditorRoute,
  click,
  button,
  checkpoints,
  memories,
  change,
  savedLocal,
  entry
} from "../helpers/editor-session.ts";
import { CHAPTER, PROJECT, OTHER, TASK, writerRule } from "../helpers/writer-fixture.ts";
import { writerFailure, writerJson } from "../helpers/writer-stream.ts";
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
  title,
  expand,
  tree,
  prior
} from "../helpers/intent-sidebar.ts";
vi.mock("../../apps/web/src/features/auth/provider.tsx", () => ({ useAuthSession: () => editorAuth }));
setupEditorRoute();

const before = (): boolean => !window.dispatchEvent(new Event("beforeunload", { cancelable: true }));

describe("#188 持有资格和认证边界", () => {
  it.each(["busy", "disabled"] as const)(
    "锁 %s 时只读，零写。接手不信任未过期列表缓存，核实新规则后才能编辑",
    async (why) => {
      const t = intentFixture();
      t.f.rule = ruleWith("最初的意图。", 7);
      t.locks.state[why] = true;
      const bind = vi.spyOn(selections, "createRuleSelectionSession");
      await t.open();
      const owner = bind.mock.results.at(-1)?.value as selections.RuleSelectionSession;
      const old = owner.getSnapshot().patchController;
      const form = panel().getByRole("form");
      expect(summary()).toHaveValue("最初的意图。");
      expect(summary()).toBeDisabled();
      expect(button(saveIntent)).toBeDisabled();
      expect(button("添加意图")).toBeDisabled();
      fireEvent.keyDown(summary(), { ctrlKey: true, key: "Enter" });
      fireEvent.submit(form);
      await act(async () => {
        old.setForm(rulePatchFormFromRule(ruleWith("伪造输入。", 7)));
        await old.submit();
      });
      expect(t.patches).toHaveLength(0);
      t.f.rule = ruleWith(alternate);
      const wait = delayedRead<Response>();
      const reads = t.rules.mock.calls.length;
      t.rules.mockImplementation(() => wait.promise);
      t.locks.state[why] = false;
      try {
        await click("接手编辑");
        await screen.findByRole("button", { name: title });
        await waitFor(() => {
          expect(t.rules.mock.calls.length).toBeGreaterThan(reads);
        });
        await click(title);
        expect(panel().queryByRole("form")).toBeNull();
        expect(document.body).not.toHaveTextContent("最初的意图。");
        fireEvent.submit(form);
        await old.submit();
        expect(t.patches).toEqual([]);
      } finally {
        await act(async () => {
          wait.resolve(pageReply([t.f.rule]));
          await wait.promise;
        });
      }
      t.rules.mockImplementation(() => pageReply([t.f.rule]));
      await waitFor(() => {
        expect(summary()).toHaveValue(alternate);
      });
      expect(summary()).toBeEnabled();
      expect(t.account).toHaveBeenCalledTimes(2);
      expect(t.workspace).toHaveBeenCalledTimes(2);
      expect(t.read).toHaveBeenCalledTimes(2);
      fill(summary(), localText);
      await click(saveIntent);
      await panel().findByText(updated);
      expect(t.patches.map((p) => p.body.revision)).toEqual([8]);
    }
  );
  it.each(["freeze", "pagehide", "失锁", "身份清理", "卸载"] as const)(
    "%s 取消在途保存且原处理函数不能再次发命令",
    async (why) => {
      const bind = vi.spyOn(selections, "createRuleSelectionSession");
      const t = intentFixture();
      const app = await t.start();
      const owner = bind.mock.results.at(-1)?.value as selections.RuleSelectionSession;
      const old = owner.getSnapshot().patchController;
      const form = panel().getByRole("form");
      const gate = delayedRead<Response>();
      t.patch.mockImplementationOnce(() => gate.promise);
      try {
        await click(saveIntent);
        await waitFor(() => {
          expect(t.patches).toHaveLength(1);
        });
        await act(async () => {
          if (why === "失锁") t.locks.drop();
          else if (why === "身份清理") {
            for (const item of [...checkpoints]) await item.checkpointForAuthTransition();
            for (const item of [...memories]) await item.clearForAuthTransition();
            app.rendered.unmount();
          } else if (why === "卸载") app.rendered.unmount();
          else (why === "freeze" ? document : window).dispatchEvent(new Event(why));
          await Promise.resolve();
        });
        await waitFor(() => {
          expect(t.locks.held.size).toBe(0);
        });
        expect(t.patches[0]?.signal?.aborted).toBe(true);
        fireEvent.submit(form);
        await old.submit();
        await old.retryAfterReview();
        await old.checkAgain();
      } finally {
        await act(async () => {
          gate.resolve(writerJson(ruleWith(localText)));
          await gate.promise;
        });
      }
      expect(t.patches).toHaveLength(1);
      expect(document.body).not.toHaveTextContent(localText);
      expect(screen.queryByDisplayValue(localText)).toBeNull();
      expect(screen.queryByText(updated)).toBeNull();
      expect(JSON.stringify([localStorage, sessionStorage])).not.toContain(localText);
      expect(before()).toBe(false);
      if (why !== "卸载" && why !== "身份清理") {
        t.f.rule = ruleWith(alternate);
        await click(why === "失锁" ? "重新核对" : entry);
        await expand();
        expect(summary()).toHaveValue(alternate);
        expect(button("保存版本")).toBeEnabled();
      }
    }
  );
  it.each(["规则", "大纲", "写入"] as const)("%s 发现项目权限已经撤销，侧栏与正文一起撤下", async (why) => {
    const t = intentFixture();
    const denied = () => writerFailure("project.not_found", 404);
    if (why === "规则") t.rules.mockImplementation(denied);
    if (why === "大纲") t.outlineRead.mockImplementation(denied);
    const app = await t.open(false);
    if (why === "大纲") await click(title);
    if (why === "写入") {
      await expand();
      await click("添加意图");
      fill(summary(), localText);
      t.patch.mockImplementationOnce(denied);
      await click(saveIntent);
    }
    await screen.findByText(/无法继续核实章节访问权限/u);
    expect(screen.queryByRole("complementary", { name: "创作意图侧栏" })).toBeNull();
    expect(t.locks.held.size).toBe(0);
    expect(app.client.getQueryData(qk.chapterDraft(CHAPTER))).toBeUndefined();
    expect(screen.queryByDisplayValue(localText)).toBeNull();
    expect(t.patches).toHaveLength(why === "写入" ? 1 : 0);
  });
  it.each(["route", "logout"] as const)("有未决意图时 %s 要告知只有正文会保留，取消不清表单", async (why) => {
    const t = intentFixture();
    const app = await t.start();
    const go = vi.fn();
    const ask = (): void => {
      act(() => {
        app.guard.intercept(why, go);
      });
    };
    expect(before()).toBe(true);
    await click("查看源码");
    change("正文也在编辑。");
    ask();
    expect(screen.getByRole("dialog")).toHaveTextContent(/不包含这份表单/u);
    expect(go).not.toHaveBeenCalled();
    if (why === "route") {
      expect(button("保存为版本")).toBeDisabled();
      expect(button("丢弃改动")).toBeDisabled();
    }
    await click(why === "route" ? "继续编辑" : "取消退出");
    expect(summary()).toHaveValue(localText);
    expect(summary()).toBeEnabled();
    ask();
    await click(why === "route" ? "保留草稿稍后再编" : "保留正文并退出登录");
    await waitFor(() => {
      expect(go).toHaveBeenCalledOnce();
    });
    expect(savedLocal()?.working?.content).toBe("正文也在编辑。");
    expect(JSON.stringify([localStorage, sessionStorage])).not.toContain(localText);
    expect(before()).toBe(false);
    expect(t.patches).toEqual([]);
    expect(t.writes).toEqual([]);
  });
});

describe("#188 读取校验", () => {
  it.each(["缺失", "项目", "卷", "章", "多行", "游标", "枚举", "重复", "条数", "临时错误"] as const)(
    "%s 不可假作当前规则，恢复后仍须明确读取",
    async (why) => {
      const t = intentFixture();
      const sample = writerRule();
      const wrong = () => {
        switch (why) {
          case "缺失":
            return pageReply([]);
          case "项目":
            return pageReply([{ ...sample, project_id: OTHER }]);
          case "卷":
            return pageReply([{ ...sample, volume_id: OTHER }]);
          case "章":
            return pageReply([{ ...sample, chapter_number: 9 }]);
          case "多行":
            return pageReply([sample, { ...sample, id: OTHER }]);
          case "游标":
            return Response.json({
              data: [sample],
              page: { limit: 20, cursor: null, next_cursor: "more", has_more: true },
              meta: { request_id: OTHER, trace_id: TASK }
            });
          case "枚举":
            return pageReply([
              { ...sample, hook_design: { author_intents: [{ ...prior, kind: "mystery" }] } }
            ]);
          case "重复":
            return pageReply([{ ...sample, hook_design: { author_intents: [prior, prior] } }]);
          case "条数":
            return pageReply([
              {
                ...sample,
                hook_design: {
                  author_intents: Array.from({ length: 21 }, () => ({ ...prior, id: createUuidV7() }))
                }
              }
            ]);
          case "临时错误":
            return writerFailure("request.validation_failed", 400);
        }
      };
      t.rules.mockImplementation(wrong);
      await t.open(false);
      await click(title);
      if (why === "缺失") {
        expect(await panel().findByText(/可以直接写正文/u)).toBeVisible();
        expect(panel().queryByRole("alert")).toBeNull();
      } else expect(await panel().findByRole("alert")).toBeVisible();
      expect(panel().queryByRole("form")).toBeNull();
      t.rules.mockImplementation(() => pageReply([t.f.rule]));
      await click("重新读取规则");
      await panel().findByRole("form");
      expect(button("添加意图")).toBeEnabled();
      expect(t.patches).toEqual([]);
    }
  );
  it("跨项目树数据拒绝，失效后的旧关联在提交瞬间也不能通过", async () => {
    const t = intentFixture();
    t.outlineRead.mockImplementation(() => writerJson({ ...tree, project_id: OTHER, nodes: [] }));
    const app = await t.start();
    expect(outline()).toBeDisabled();
    t.outlineRead.mockImplementation(() => writerJson(tree));
    await click("重新读取大纲");
    await waitFor(() => {
      expect(outline()).toBeEnabled();
    });
    fill(outline(), TASK);
    expect(button(saveIntent)).toBeEnabled();
    await act(async () => {
      await app.client.invalidateQueries({ queryKey: qk.outlineTree(PROJECT), refetchType: "none" });
      fireEvent.submit(panel().getByRole("form"));
    });
    await waitFor(() => {
      expect(summary()).toBeEnabled();
    });
    expect(t.patches).toHaveLength(0);
    expect(button("保存版本")).toBeDisabled();
    expect(summary()).toHaveValue(localText);
  });
});
