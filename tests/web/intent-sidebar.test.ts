// @vitest-environment jsdom

/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：核对本章意图表单、精确筛选、完整对象、保存回读和同项目失效。
 */

import { AuthorIntentKindSchema, AuthorIntentListSchema, UuidSchema } from "@narrative-maestro/shared";
import { fireEvent, screen, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { qk } from "../../apps/web/src/api/query-keys.ts";
import {
  editorAuth,
  setupEditorRoute,
  click,
  button,
  savedLocal,
  source,
  change
} from "../helpers/editor-session.ts";
import { PROJECT, OTHER, VOLUME, TASK, CHAPTER, writerRule } from "../helpers/writer-fixture.ts";
import { planReply, writerFailure } from "../helpers/writer-stream.ts";
import {
  intentFixture,
  title,
  localText,
  hook,
  summary,
  kind,
  payoff,
  outline,
  fill,
  rulePath,
  patchPath,
  panel,
  saveIntent,
  updated,
  prior,
  add
} from "../helpers/intent-sidebar.ts";
vi.mock("../../apps/web/src/features/auth/provider.tsx", () => ({ useAuthSession: () => editorAuth }));
setupEditorRoute();

describe("#188 本章创作意图", () => {
  it.each([true, false])("刷新时改为另一份已确认安排，只保留尚未处理的输入（有输入 %s）", async (dirty) => {
    const t = intentFixture();
    if (dirty) await t.start();
    else await t.open();
    const assigned = writerRule({
      id: OTHER,
      chapter_number: 18,
      hook_design: { ...hook, author_intents: [prior] }
    });
    t.rules.mockImplementation(() => planReply(assigned, "confirmed"));
    await click("刷新本章安排");
    await waitFor(() => {
      if (dirty) {
        expect(panel().getByText(/本章已关联另一份安排/u)).toBeVisible();
        expect(summary()).toHaveValue(localText);
        expect(summary()).toBeDisabled();
        expect(button(saveIntent)).toBeDisabled();
      } else {
        expect(summary()).toHaveValue(prior.summary);
        expect(summary()).toBeEnabled();
      }
    });
    expect(t.patches).toHaveLength(0);
  });

  it("另一窗口改变关联，保存携带原章且保留输入，不能提交到已归别章的安排", async () => {
    const t = intentFixture();
    await t.start();
    const before = t.f.rule;
    t.patch.mockImplementationOnce((body) =>
      body.chapter_id === CHAPTER ? writerFailure("rule.not_found", 404) : t.commit(body)
    );
    await click(saveIntent);
    await waitFor(() => {
      expect(t.patches).toHaveLength(1);
    });
    expect(t.f.rule).toEqual(before);
    expect(t.patches[0]?.body.chapter_id).toBe(CHAPTER);
    await panel().findByText(/保存已暂停/u);
    expect(summary()).toHaveValue(localText);
    expect(panel().queryByRole("button", { name: saveIntent })).toBeNull();
    expect(t.patches).toHaveLength(1);
  });
  it("第18章可修改另一卷第4章位置的已确认安排，断线后只查回原章", async () => {
    const t = intentFixture({ chapter_number: 18 });
    t.f.rule = writerRule({ volume_id: OTHER, hook_design: hook });
    t.rules.mockImplementation(() => planReply(t.f.rule, "confirmed"));
    t.patch.mockImplementationOnce((body) => {
      t.commit(body);
      throw new TypeError("响应丢失");
    });
    const app = await t.start();
    await click(saveIntent);
    await panel().findByText(updated);
    expect(t.patches).toHaveLength(1);
    expect(t.patches[0]?.body.chapter_id).toBe(CHAPTER);
    expect(t.f.rule).toMatchObject({ chapter_number: 4, volume_id: OTHER, revision: 8 });
    expect(app.requests.some((r) => r.path.includes("/rules?"))).toBe(false);
    expect(summary()).toHaveValue(localText);
  });
  it("简述按去除两端空白后的码点计数，计数与保存边界一致", async () => {
    const t = intentFixture();
    await t.open();
    const exact = "𠮷".repeat(500);
    await add("  " + exact + "  ");
    expect(panel().getByText("500 / 500")).toBeVisible();
    expect(button(saveIntent)).toBeEnabled();
    fill(summary(), exact + "夜");
    expect(panel().getByText("501 / 500")).toBeVisible();
    expect(button(saveIntent)).toBeDisabled();
    fill(summary(), "𠮷".repeat(498) + "e\u0301");
    expect(panel().getByText("500 / 500")).toBeVisible();
    fill(summary(), exact);
    await click(saveIntent);
    await panel().findByText(updated);
    expect(t.patches[0]?.body.hook_design?.["author_intents"]).toMatchObject([{ summary: exact }]);
  });
  it("进入编辑后按原章读取安排，展开才读大纲，折叠保留输入和焦点", async () => {
    const t = intentFixture();
    const app = await t.open(false);
    await panel().findByText(/本章安排第 7 版/u);
    expect(t.outlineRead).not.toHaveBeenCalled();
    expect(button(title)).toHaveAttribute("aria-expanded", "false");
    await click(title);
    await add();
    expect(summary()).toHaveFocus();
    expect(button("保存版本")).toBeDisabled();
    expect(button("丢弃")).toBeDisabled();
    await screen.findByRole("option", { name: /灯火/u });
    fireEvent.keyDown(summary(), { key: "Escape" });
    expect(button(title)).toHaveFocus();
    expect(button(title)).toHaveAttribute("aria-expanded", "false");
    expect(panel().queryByRole("textbox")).toBeNull();
    await click(title);
    expect(summary()).toHaveValue(localText);
    await click("收起创作意图");
    expect(button(title)).toHaveFocus();
    expect(t.writes).toEqual([]);
    expect(t.patches).toEqual([]);
    const paths = app.requests
      .filter((r) => r.path === rulePath)
      .map((r) => [r.path, r.init.signal?.aborted]);
    // 开发态重挂取消第一次读取，本次编辑期只接收第二次。
    expect(paths).toEqual([
      [rulePath, true],
      [rulePath, false]
    ]);
  });
  it.each(AuthorIntentKindSchema.options)(
    "用 %s 声明，PATCH 和读回共用原标识、全部钩子和版本",
    async (value) => {
      const t = intentFixture();
      const app = await t.open();
      await add("  " + localText + "  ");
      fill(kind(), value);
      fill(outline(), TASK);
      const conditioned = value !== "plot_adjustment" && value !== "character_change";
      if (conditioned) fill(payoff(), "100000");
      else expect(panel().queryByRole("textbox", { name: /预计回收/u })).toBeNull();
      expect(panel().queryByText(/免审|忽略规则/u)).toBeNull();
      expect(panel().getByText(/会参考你写下的用意/u)).toBeVisible();
      expect(t.patches).toHaveLength(0);
      expect(savedLocal()).toBeNull();
      await click(saveIntent);
      await panel().findByText(updated);
      expect(t.patches).toHaveLength(1);
      const patch = t.patches[0];
      if (!patch) throw Error("未读到请求");
      const [item] = AuthorIntentListSchema.parse(patch.body.hook_design?.["author_intents"]);
      const id = UuidSchema.parse(item?.id);
      expect(patch.body).toEqual({
        chapter_id: CHAPTER,
        revision: 7,
        hook_design: {
          ...hook,
          author_intents: [
            {
              id,
              kind: value,
              summary: localText,
              related_outline_id: TASK,
              ...(conditioned ? { expected_payoff_chapter: 100000 } : {})
            }
          ]
        }
      });
      expect(patch.headers.has("idempotency-key")).toBe(false);
      expect(patch.headers.get("x-csrf-token")).toBeTruthy();
      expect(summary()).toHaveValue(localText);
      expect(kind()).toHaveValue(value);
      expect(outline()).toHaveValue(TASK);
      expect(panel().getByText(/当前安排第 8 版/u)).toBeVisible();
      expect(panel().getByText(/上次审核用的是第 7 版/u)).toBeVisible();
      expect(panel().getByText(/必须重新审核/u)).toBeVisible();
      expect(panel().getByText("意图编号 " + id)).not.toBeVisible();
      fireEvent.click(panel().getByText("查看编号"));
      expect(panel().getByText("意图编号 " + id)).toBeVisible();
      expect(button("保存版本")).toBeEnabled();
      expect(t.writes).toEqual([]);
      expect(app.requests.slice(-2).map((r) => r.path)).toEqual([patchPath, rulePath]);
      fill(summary(), "第二稿");
      await click(saveIntent);
      await panel().findByText(/当前安排第 9 版/u);
      expect(t.patches[1]?.body).toMatchObject({
        revision: 8,
        hook_design: { author_intents: [{ id, summary: "第二稿" }] }
      });
    }
  );
  it("只使当前项目全部筛选变体失效，精确命中项按读取结果结算", async () => {
    const t = intentFixture();
    const app = await t.start();
    const keys = [
      qk.rules(PROJECT),
      qk.rules(PROJECT, { chapter_number: 4 }),
      qk.rules(PROJECT, { volume_id: VOLUME }),
      qk.rules(PROJECT, { chapter_number: 5, volume_id: VOLUME })
    ];
    const elsewhere = qk.rules(OTHER, { chapter_number: 4, volume_id: VOLUME });
    for (const key of [...keys, elsewhere]) app.client.setQueryData(key, { pages: [], pageParams: [] });
    await click(saveIntent);
    await panel().findByText(updated);
    for (const key of keys) expect(app.client.getQueryState(key)?.isInvalidated).toBe(true);
    expect(app.client.getQueryState(elsewhere)?.isInvalidated).toBe(false);
    const exact = qk.chapterRule(PROJECT, CHAPTER);
    expect(app.client.getQueryState(exact)?.isInvalidated).toBe(false);
    expect(app.client.getQueryData(exact)).toMatchObject({
      chapter_id: CHAPTER,
      rule: t.f.rule
    });
  });
  it("移除已有条目时确认。取消零写，保存以显式空数组保留其它键", async () => {
    const t = intentFixture();
    t.f.rule = writerRule({ hook_design: { ...hook, author_intents: [prior] } });
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
    await t.open();
    expect(summary()).toHaveValue(prior.summary);
    await click("移除第 1 条");
    expect(button("添加意图")).toHaveFocus();
    await click(saveIntent);
    expect(confirm).toHaveBeenCalledOnce();
    expect(t.patches).toEqual([]);
    expect(panel().queryByRole("textbox")).toBeNull();
    confirm.mockReturnValue(true);
    await click(saveIntent);
    await panel().findByText(updated);
    expect(t.patches.map((v) => v.body)).toEqual([
      { chapter_id: CHAPTER, revision: 7, hook_design: { ...hook, author_intents: [] } }
    ]);
  });
  it("切换类型不擅自移除预计回收章，纠正前不能保存", async () => {
    const t = intentFixture();
    await t.start();
    fill(payoff(), "8");
    fill(kind(), "plot_adjustment");
    expect(payoff()).toHaveValue("8");
    expect(button(saveIntent)).toBeDisabled();
    fireEvent.submit(panel().getByRole("form"));
    expect(t.patches).toHaveLength(0);
    fill(payoff(), "");
    expect(panel().queryByRole("textbox", { name: /预计回收/u })).toBeNull();
    expect(button(saveIntent)).toBeEnabled();
  });
  it("正文与意图分别保留，撤销意图须确认且不清正文", async () => {
    const t = intentFixture();
    await t.start();
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
    await click("显示格式标记");
    change("另外的正文𠮷");
    await click("撤销意图修改");
    expect(summary()).toHaveValue(localText);
    confirm.mockReturnValue(true);
    await click("撤销意图修改");
    expect(panel().queryByRole("textbox")).toBeNull();
    expect(source()).toHaveValue("另外的正文𠮷");
    await waitFor(() => {
      expect(button("保存版本")).toBeEnabled();
    });
    await click("退出编辑");
    await click("保留草稿稍后再编");
    await waitFor(() => {
      expect(savedLocal()?.working?.content).toBe("另外的正文𠮷");
    });
    expect(t.patches).toHaveLength(0);
  });
});

describe("#188 保存后的键盘定位", () => {
  it("提交按钮离开文档后，焦点回到核实状态", async () => {
    const t = intentFixture();
    await t.start();
    button(saveIntent).focus();
    await click(saveIntent);
    const status = await panel().findByText(updated);
    expect(status).toHaveFocus();
    fireEvent.keyDown(status, { key: "Escape" });
    expect(button(title)).toHaveFocus();
  });
});
