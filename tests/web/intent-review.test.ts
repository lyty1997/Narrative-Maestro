// @vitest-environment jsdom

/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：联测意图保存与章节发布、回退、审核决定使用的权威基线。
 */

import { act, fireEvent, screen, waitFor } from "@testing-library/react";
import { describe, it, expect, vi } from "vitest";
import {
  editorAuth,
  setupEditorRoute,
  click,
  button,
  source,
  change,
  publish
} from "../helpers/editor-session.ts";
import { delayedRead } from "../helpers/browser-chapter-locks.ts";
import { RULE, EVENT, writerReviewed } from "../helpers/writer-fixture.ts";
import {
  intentFixture,
  localText,
  alternate,
  summary,
  add,
  fill,
  panel,
  saveIntent,
  updated,
  ruleWith
} from "../helpers/intent-sidebar.ts";
import { draft, report, revertFailure } from "../helpers/revert.ts";
import { BASE } from "../helpers/versions.ts";
import { openVersionText } from "../helpers/chapter-workspace.ts";
vi.mock("../../apps/web/src/features/auth/provider.tsx", () => ({ useAuthSession: () => editorAuth }));
setupEditorRoute();

const pub = "保存后重新提交审核";
const rev = "恢复后重新提交审核";
const must = /必须重新审核/u;
const ready = "恢复此版本";
const subject = "将渡船的线索写回桥下";
const previous = async () => {
  await click("查看版本历史");
  await openVersionText(BASE);
  return screen.findByRole("button", { name: ready });
};
const send = async () => {
  fill(await screen.findByRole("textbox", { name: "恢复说明" }), subject);
  await click("确认恢复");
};

describe("#188 规则写入前后的章节动作", () => {
  it("未提交与在途期间保持正文可写，阻止回退及审核借权，取消操作和旧按钮不能绕过", async () => {
    const t = intentFixture();
    await t.open();
    const rollback = await previous();
    const original = button("保存版本");
    const delayed = delayedRead<Response>();
    const intent = "溯源后的意图。";
    t.patch.mockImplementationOnce(() => delayed.promise);
    try {
      await add(intent);
      expect(panel().getByText(/可选择是否重审/u)).toBeVisible();
      expect(screen.queryByRole("button", { name: ready })).toBeNull();
      fireEvent.click(rollback);
      fireEvent.click(original);
      await click("准备审核决定");
      await waitFor(() => {
        expect(screen.getByText(/先处理本章创作意图/u)).toBeVisible();
      });
      await click("显示格式标记");
      change("保留这段。");
      await click(saveIntent);
      await waitFor(() => {
        expect(t.patches).toHaveLength(1);
      });
      expect(button("保存版本")).toBeDisabled();
      expect(panel().queryByText(updated)).toBeNull();
      expect(panel().queryByText(/可选择是否重审/u)).toBeNull();
      expect(screen.queryByRole("button", { name: ready })).toBeNull();
      expect(t.writes).toEqual([]);
      expect(t.versions.posts).toHaveLength(0);
      source().focus();
      change("修改后的段落。");
    } finally {
      await act(async () => {
        const data = t.patches[0]?.body;
        delayed.resolve(data ? t.commit(data) : revertFailure("rule.not_found"));
        await delayed.promise;
      });
    }
    await panel().findByText(updated);
    expect(summary()).toHaveValue(intent);
    expect(source()).toHaveValue("修改后的段落。");
    expect(source()).toHaveFocus();
    expect(button(ready)).toBeEnabled();
    expect(button("保存版本")).toBeEnabled();
  });
  it.each(["发布", "回退"] as const)(
    "确认保存意图前后%s 的可选及强制重审，请求只带当前规则",
    async (operation) => {
      const t = intentFixture();
      t.f.fast = true;
      await t.open();
      const saving = operation === "发布";
      const label = saving ? pub : rev;
      const launch = async () => {
        await click(saving ? "保存版本" : ready);
        return screen.findByRole("checkbox", { name: label });
      };
      if (!saving) await previous();
      const initial = await launch();
      expect(initial).toBeEnabled();
      if (saving) expect(initial).not.toBeChecked();
      else {
        expect(initial).toBeChecked();
        fireEvent.click(initial);
        expect(initial).not.toBeChecked();
      }
      await click(saving ? "返回编辑" : "取消恢复");
      await add();
      await click(saveIntent);
      await panel().findByText(updated);
      const required = await launch();
      expect(required).toBeDisabled();
      expect(required).toBeChecked();
      if (saving) {
        await click("确认保存");
        await screen.findByText(/已保存版本/u);
        expect(t.writes.map((w) => w.path)).toEqual([draft, publish]);
        expect(t.writes[1]?.data).toMatchObject({
          submit_for_review: true,
          review_rule_id: RULE,
          review_rule_revision: 8
        });
      } else {
        t.versions.server.revert = () => revertFailure("content_safety.revert_blocked");
        await send();
        await waitFor(() => {
          expect(t.versions.posts).toHaveLength(1);
        });
        expect(t.versions.posts[0]?.body).toMatchObject({
          submit_for_review: true,
          review_rule_id: RULE,
          review_rule_revision: 8
        });
      }
    }
  );
  it.each(["历史报告", "意图不同", "规则改变"] as const)("%s 始终按同一策略要求重审", async (why) => {
    const legacy = writerReviewed().latest_review;
    if (!legacy) throw Error("缺少审核报告");
    const t = intentFixture({
      latest_review:
        why === "历史报告"
          ? legacy
          : why === "意图不同"
            ? { ...report, reviewed_author_intent_ids: [EVENT] }
            : { ...report, reviewed_rule_revision: 5 }
    });
    await t.open();
    expect(panel().getByText(must)).toBeVisible();
    await click("保存版本");
    expect(await screen.findByRole("checkbox", { name: pub })).toBeDisabled();
    await click("返回编辑");
    await previous();
    await click(ready);
    const toggle = await screen.findByRole("checkbox", { name: rev });
    expect(toggle).toBeChecked();
    expect(toggle).toBeDisabled();
    await click("取消恢复");
    expect(t.patches).toEqual([]);
    expect(t.writes).toEqual([]);
    expect(t.versions.posts).toEqual([]);
  });
  it.each(["发布", "回退"] as const)("%s 的 422 后核实规则和报告，保留正文并强制重审", async (operation) => {
    const t = intentFixture();
    await t.open();
    await click("显示格式标记");
    const text = "本地在修订的渡口。";
    change(text);
    const saving = operation === "发布";
    if (!saving) await previous();
    await click(saving ? "保存版本" : ready);
    const checkbox = await screen.findByRole("checkbox", { name: saving ? pub : rev });
    if (checkbox.matches(":checked")) fireEvent.click(checkbox);
    const observed = { info: 0, rule: 0 };
    function drift(): Response {
      observed.info = t.metadata.mock.calls.length;
      observed.rule = t.rules.mock.calls.length;
      t.f.rule = ruleWith(alternate);
      return revertFailure("review.intent_requires_review");
    }
    if (saving) {
      t.send.mockImplementationOnce(drift);
      await click("确认保存");
    } else {
      t.versions.server.revert = drift;
      await send();
    }
    await panel().findByText(must);
    await waitFor(() => {
      expect(summary()).toHaveValue(alternate);
    });
    expect(t.metadata.mock.calls.length).toBeGreaterThan(observed.info);
    expect(t.rules.mock.calls.length).toBeGreaterThan(observed.rule);
    expect(source()).toHaveValue(text);
    expect(t.patches).toEqual([]);
    expect(t.versions.posts).toHaveLength(saving ? 0 : 1);
    expect(t.writes.map((w) => w.path)).toEqual(saving ? [draft, publish] : []);
    const rejected = saving ? t.writes[1]?.data : t.versions.posts[0]?.body;
    expect(rejected).toMatchObject({ submit_for_review: false });
    expect(rejected).not.toHaveProperty("review_rule_id");
    expect(rejected).not.toHaveProperty("review_rule_revision");
    await click(saving ? "保存版本" : ready);
    expect(await screen.findByRole("checkbox", { name: saving ? pub : rev })).toBeDisabled();
  });
  it("意图草稿不作为审核依据，也不会被已加载的报告覆盖", async () => {
    const t = intentFixture();
    await t.start();
    expect(summary()).toHaveValue(localText);
    expect(panel().getByText(/当前意图编号 无/u)).toBeInTheDocument();
    expect(panel().queryByText(must)).toBeNull();
    expect(panel().getByText(/创作意图还有改动/u)).toBeVisible();
    expect(button("保存版本")).toBeDisabled();
  });
});
