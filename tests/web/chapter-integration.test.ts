// @vitest-environment jsdom

/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：在真实章节工作台交叠编辑、审核、重读与规则变更。
 */

import { describe, expect, it, vi } from "vitest";
import { screen, waitFor, fireEvent } from "@testing-library/react";
import {
  editorAuth,
  setupEditorRoute,
  editorFixture,
  click,
  button,
  change,
  source,
  entry,
  savedLocal,
  storageKey,
  publish,
  discard,
  decide,
  seedLocal
} from "../helpers/editor-session.ts";
import { draftSamples } from "../helpers/draft-fixture.ts";
import { writerFailure, writerJson } from "../helpers/writer-stream.ts";
import { writerRule, RULE, EVENT, TASK } from "../helpers/writer-fixture.ts";
import { draft } from "../helpers/revert.ts";
import type { WorkingCopy } from "../../apps/web/src/features/editor/draft-record.ts";
import * as keys from "../../apps/web/src/api/idempotency.ts";

vi.mock("../../apps/web/src/features/auth/provider.tsx", () => ({ useAuthSession: () => editorAuth }));
setupEditorRoute();
const text = "手稿正文𠮷";
const checkbox = () => screen.getByRole("checkbox", { name: "保存后重新提交审核" });
const missing = (name: string) => {
  expect(screen.queryByRole("button", { name })).toBeNull();
};

describe("#162 编辑、审核与读回的组合", () => {
  it.each(["保存", "丢弃"] as const)("%s 已确认后仅重读，不用重试 POST 来修复读取", async (kind) => {
    const saving = kind === "保存";
    const t = editorFixture(saving ? draftSamples.absent : draftSamples.known);
    seedLocal(null, true);
    await t.open();
    await click(saving ? entry : "继续编辑");
    await click("显示格式标记");
    change(text);
    const backup = savedLocal()?.backup;
    const history = localStorage.getItem(storageKey);
    if (saving) t.read.mockImplementationOnce(() => writerJson(t.f.draft));
    t.read.mockImplementationOnce(() => writerFailure("system.dependency_unavailable", 503));
    await click(saving ? "保存版本" : "丢弃");
    await click(saving ? "确认保存" : "确认丢弃");
    await screen.findByText(/保存已完成，还需确认|丢弃已处理，还需确认/u);
    expect(savedLocal()?.backup).toEqual(backup);
    if (saving) expect(savedLocal()?.working?.content).toBe(text);
    else expect(localStorage.getItem(storageKey)).toBe(history);
    const after = t.writes.map((w) => w.path);
    expect(after).toEqual(saving ? [draft, publish] : [discard]);
    for (const label of ["丢弃", "保存版本"]) expect(button(label)).toBeDisabled();
    missing("继续核对保存结果");
    missing("继续核对丢弃结果");
    await click("退出编辑");
    await click("继续编辑");
    await click(saving ? "刷新版本" : "重新查看草稿");
    await waitFor(() => {
      expect(t.writes.map((w) => w.path)).toEqual(after);
      expect(t.locks.held.size).toBe(0);
    });
    expect(savedLocal()?.working).toBeNull();
    if (saving) expect(savedLocal()?.backup?.content).toBe(text);
    else expect(savedLocal()?.backup).toEqual(backup);
  });

  it("作者确认后草稿同步成功但 Rule 升版，旧确认不发布，再确认只用新依据", async () => {
    const t = editorFixture();
    t.f.fast = true;
    await t.open();
    await click(entry);
    await click("显示格式标记");
    change(text);
    await click("保存版本");
    await screen.findByRole("button", { name: "确认保存" });
    expect(checkbox()).toBeEnabled();
    expect(checkbox()).not.toBeChecked();
    const original = t.save.getMockImplementation();
    if (!original) throw Error("需要真实草稿回执");
    t.save.mockImplementationOnce((raw) => {
      t.f.rule = writerRule({ revision: 8 });
      return original(raw);
    });
    await click("确认保存");
    await waitFor(() => {
      expect(t.writes.map((w) => w.path)).toEqual([draft]);
      expect(screen.getByText(/未能保存正式版/u)).toBeVisible();
    });
    expect(savedLocal()?.working?.content).toBe(text);
    expect(source()).toHaveValue(text);
    await click("保存版本");
    await screen.findByRole("button", { name: "确认保存" });
    expect(checkbox()).toBeDisabled();
    expect(checkbox()).toBeChecked();
    await click("确认保存");
    await screen.findByText(/已保存版本/u);
    expect(t.writes.map((w) => w.path)).toEqual([draft, draft, publish]);
    expect(t.writes[2]?.data).toMatchObject({
      review_rule_id: RULE,
      review_rule_revision: 8,
      submit_for_review: true
    });
    expect(savedLocal()?.backup?.content).toBe(text);
  });

  it("同页决定选定后工作稿被同文的新副本替换，旧确认不得发出", async () => {
    const t = editorFixture();
    await t.open();
    await click(entry);
    await click("显示格式标记");
    change(text);
    await click("准备审核决定");
    await click("确认通过");
    const after = button("通过并保留草稿");
    const raw = localStorage.getItem(storageKey);
    const changed = seedLocal(text, false);
    expect(changed).not.toBe(raw);
    fireEvent.click(after);
    await waitFor(() => {
      missing("通过并保留草稿");
    });
    expect(t.writes).toHaveLength(0);
    expect(localStorage.getItem(storageKey)).toBe(changed);
  });
});

function savedWork(changes: Partial<WorkingCopy> = {}, previous = false): string {
  seedLocal(draftSamples.known.draft_content_temp, true, previous);
  const slots = savedLocal();
  if (!slots?.working) throw new Error("缺工作副本");
  const data = JSON.stringify({
    ...slots,
    working: {
      ...slots.working,
      draft_session_id: draftSamples.known.draft_session_id,
      sync_status: "synced_to_l2",
      ...changes
    }
  });
  localStorage.setItem(storageKey, data);
  return data;
}

describe("#162 退出编辑后决定的依据", () => {
  const prepare = "准备审核决定";
  const accept = "通过并保留草稿";
  const forbidden = /还不确定最新的修改有没有备份/u;
  it.each([
    ["APPROVED", "确认通过", accept],
    ["REVISING", "修改章节", "提交决定 · 修改章节"],
    ["BLOCKED", "暂停自动生成", "提交决定 · 暂停自动生成"]
  ] as const)("本机与云端一致，重进工作台可选 %s，保留两层原件", async (status, label, submit) => {
    const t = editorFixture(draftSamples.known);
    const raw = savedWork();
    await t.open();
    await click(prepare);
    await click(label);
    await click("取消决定");
    expect(t.writes).toEqual([]);
    await click(prepare);
    await click(label);
    if (status !== "APPROVED") await screen.findByText(/工作稿会保留，继续编辑时可以查看变化/u);
    await click(submit);
    await screen.findByText(
      /正式版已通过。|本章已退回修改。|本章已暂停自动生成，你仍可以自己写。|决定已提交。本章又有了变化/u
    );
    expect(t.writes).toMatchObject([
      { path: decide, data: { decision: status, review_report_id: EVENT, chapter_revision: 7 } }
    ]);
    expect(t.f.draft).toEqual(draftSamples.known);
    expect(localStorage.getItem(storageKey)).toBe(raw);
    expect(t.locks.held.size).toBe(0);
  });

  it.each([
    ["旧登录", {}, true, draftSamples.known],
    ["待同步", { sync_status: "pending_save" }, false, draftSamples.known],
    ["同步失败", { sync_status: "sync_failed" }, false, draftSamples.known],
    [
      "同版本异文",
      { content: draftSamples.known.draft_content_temp.replace("\r\n", "\n") },
      false,
      draftSamples.known
    ],
    ["工作会话不符", { draft_session_id: TASK }, false, draftSamples.known],
    ["草稿版本不同", { draft_revision: 5 }, false, draftSamples.known],
    ["章节版本不同", { chapter_revision: 8 }, false, draftSamples.known],
    ["Git 引用不同", { base_git_ref: "b".repeat(40) }, false, draftSamples.known],
    ["云端来源未知", {}, false, draftSamples.unknown],
    ["云端改版", {}, false, { ...draftSamples.known, draft_base_chapter_revision: 6 }],
    ["云端已空", {}, false, draftSamples.absent]
  ] as const)("%s 不得从独立审核区发起决定", async (_, change, previous, cloud) => {
    const t = editorFixture(cloud);
    const raw = savedWork(change, previous);
    await t.open();
    const key = vi.spyOn(keys, "createIdempotencyKey");
    await click(prepare);
    await waitFor(() => {
      missing("确认通过");
      expect(screen.getByText(forbidden)).toBeVisible();
    });
    for (const name of ["确认通过", "修改章节", "暂停自动生成"]) missing(name);
    expect(t.locks.held.size).toBe(0);
    expect(key).not.toHaveBeenCalled();
    expect(t.writes).toHaveLength(0);
    expect(localStorage.getItem(storageKey)).toBe(raw);
  });

  it.each(["synced_to_l2", "pending_save"] as const)(
    "超长正式版只读，仍独立核对 50 万码点工作稿的保全状态 %s",
    async (sync_status) => {
      const content = "雨".repeat(499_999) + "𠮷";
      const cloud = { ...draftSamples.known, draft_content_temp: content };
      const t = editorFixture(cloud, { content_markdown: content + "夜" });
      const raw = savedWork({ content, sync_status });
      await t.open();
      await screen.findByRole("button", { name: prepare });
      expect(button("继续编辑")).toBeDisabled();
      expect(button("丢弃")).toBeDisabled();
      missing("保存版本");
      await click(prepare);
      if (sync_status === "synced_to_l2") {
        await click("确认通过");
        expect(button(accept)).toBeEnabled();
        await click("取消决定");
      } else {
        await screen.findByText(forbidden);
        missing("确认通过");
      }
      // 浏览器在锁回调返回的 Promise 完成后释放独占权。
      await waitFor(() => {
        expect(t.locks.held.size).toBe(0);
      });
      expect(t.writes).toHaveLength(0);
      expect(localStorage.getItem(storageKey) === raw).toBe(true);
      expect(t.f.draft.draft_content_temp === content).toBe(true);
    }
  );

  it("空字符串仍是已保全的工作稿，须明确选择保留", async () => {
    const t = editorFixture(draftSamples.empty);
    const raw = savedWork({ content: "" });
    await t.open();
    await click(prepare);
    await click("确认通过");
    missing("提交决定 · 确认通过");
    await click(accept);
    await screen.findByText(
      /正式版已通过。|本章已退回修改。|本章已暂停自动生成，你仍可以自己写。|决定已提交。本章又有了变化/u
    );
    expect(t.writes.map((w) => w.path)).toEqual([decide]);
    expect(localStorage.getItem(storageKey)).toBe(raw);
    expect(t.f.draft).toEqual(draftSamples.empty);
  });

  it.each(["空槽新建", "同文换代"] as const)("决定冻结后取令牌时%s，撤销首发", async (change) => {
    const existing = change === "同文换代";
    const t = editorFixture(draftSamples.known);
    if (existing) savedWork();
    await t.open();
    await click(prepare);
    await click("确认通过");
    const key = vi.spyOn(keys, "createIdempotencyKey");
    const fetcher = globalThis.fetch;
    let raw: string | undefined;
    vi.stubGlobal("fetch", (path: string, init: RequestInit) => {
      if (path === "/api/auth/csrf") raw = savedWork({ generation: TASK });
      return fetcher(path, init);
    });
    await click(accept);
    await waitFor(() => {
      expect(raw).toBeDefined();
      expect(t.writes).toHaveLength(0);
      expect(t.locks.held.size).toBe(0);
    });
    expect(key).toHaveBeenCalledExactlyOnceWith("chapter.review.decision.create");
    expect(localStorage.getItem(storageKey)).toBe(raw);
    await screen.findByText(/本章内容或编辑权限已变化/u);
    missing("继续确认");
  });

  it("确认时本机同文换代，保留原选择指向的报告但撤销授权", async () => {
    const t = editorFixture(draftSamples.known);
    savedWork();
    await t.open();
    const key = vi.spyOn(keys, "createIdempotencyKey");
    await click(prepare);
    await click("确认通过");
    const stale = button(accept);
    const raw = savedWork({ generation: TASK });
    fireEvent.click(stale);
    await screen.findByText(/本章内容或编辑权限已变化/u);
    expect(t.writes).toHaveLength(0);
    expect(key).not.toHaveBeenCalled();
    expect(localStorage.getItem(storageKey)).toBe(raw);
  });
});
