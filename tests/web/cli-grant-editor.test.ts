// @vitest-environment jsdom

/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：对照外部协作的材料选择、授权确认与实际提交，区分跨卷同号安排。
 */

import { createElement } from "react";
import { cleanup, fireEvent, render } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { createUuidV7, type CliPreview } from "@narrative-maestro/shared";
import type * as Client from "../../apps/web/src/api/client.ts";
import { GrantEditor } from "../../apps/web/src/features/cli/grant-editor.tsx";
import { buildMenu, materialLabel, type SelectionMenu } from "../../apps/web/src/features/cli/materials.ts";
import { PROJECT, writerRule } from "../helpers/writer-fixture.ts";

const { request } = vi.hoisted(() => ({ request: vi.fn() }));
vi.mock("../../apps/web/src/api/client.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof Client>()),
  requestJson: request
}));

function planReview(detail?: CliPreview) {
  request.mockReset();
  if (detail) request.mockResolvedValueOnce({ data: detail });
  request.mockResolvedValueOnce({
    data: [],
    meta: { active_grant_id: null },
    page: { limit: 20, cursor: null, next_cursor: null, has_more: false }
  });
}
afterEach(cleanup);
const volumes = [
  { volume_id: createUuidV7(), volume_number: 1, title: "山海" },
  { volume_id: createUuidV7(), volume_number: 5, title: "归途" }
];
const rules = volumes.map(({ volume_id }, index) =>
  writerRule({
    id: createUuidV7(),
    volume_id,
    chapter_number: 1,
    revision: 1,
    detailed_outline: "",
    writing_constraints: {
      author_note: index ? "原样保留\r\n雨声🌧" : "不写雨",
      perspective: "旁观",
      pov: "少年",
      tone: "平静",
      private: "不要共享"
    },
    hook_design: { ending: index ? "重逢" : "离别", ending_hook: "山中来信", internal: { key: "隐藏对象" } }
  })
);

function editor(menu: SelectionMenu, submit: () => void, canChat = false) {
  return createElement(GrantEditor, {
    projectId: PROJECT,
    owner: { check: vi.fn(), close: vi.fn(), signal: new AbortController().signal },
    canChat,
    menu,
    busy: false,
    submit,
    cancel: vi.fn()
  });
}

it.each([2, 8, 24, 0])("共享设备确认页显式提交创作周期 %i", async (hours) => {
  planReview({
    session_id: createUuidV7(),
    sharing: "device",
    mode: "independent",
    device_name: "试用电脑",
    pending_until: new Date(Date.now() + 600000).toISOString()
  });
  const submit = vi.fn();
  const view = render(editor({ choices: [], targets: [] }, submit));
  fireEvent.change(view.getByLabelText("作品分享码"), { target: { value: "A".repeat(43) } });
  fireEvent.change(view.getByLabelText("想请助手做什么"), { target: { value: "核对线索" } });
  fireEvent.click(view.getByRole("button", { name: "核对授权" }));
  expect(await view.findByLabelText("8 小时")).toBeChecked();
  const period = view.getByRole("group", { name: "本次创作时长" });
  expect(period.querySelectorAll("label > input[type=radio] + span")).toHaveLength(4);
  expect(period.querySelector("time")).toHaveAttribute("datetime");
  expect(period.querySelector("time")?.textContent).not.toMatch(/\d+:\d+:\d+/u);
  expect(period).toHaveTextContent("本地时间");
  const confirm = view.getByRole("button", { name: "确认授权" });
  const date = "2099-01-02T03:04";
  if (hours !== 8) fireEvent.click(view.getByLabelText(hours ? `${hours} 小时` : "自定义截止"));
  if (!hours) {
    expect(confirm).toBeDisabled();
    fireEvent.change(view.getByLabelText("截止时间"), { target: { value: date } });
  }
  fireEvent.click(confirm);
  expect(submit).toHaveBeenCalledOnce();
  expect(submit.mock.calls[0]?.[0]).toMatchObject({
    period: hours ? { hours } : { until: new Date(date).toISOString() }
  });
});

it("浏览器比写作机快一天，仍按本地时区提交自定义截止供写作机裁决", async () => {
  const date = "2031-03-17T08:20";
  const chosen = Date.parse(date);
  const now = vi.spyOn(Date, "now").mockReturnValue(chosen + 86400000);
  try {
    planReview({
      session_id: createUuidV7(),
      sharing: "device",
      mode: "independent",
      device_name: "试用电脑",
      pending_until: new Date(chosen - 3600000).toISOString()
    });
    const submit = vi.fn();
    const view = render(editor({ choices: [], targets: [] }, submit));
    fireEvent.change(view.getByLabelText("作品分享码"), { target: { value: "A".repeat(43) } });
    fireEvent.change(view.getByLabelText("想请助手做什么"), { target: { value: "只读核对" } });
    fireEvent.click(view.getByRole("button", { name: "核对授权" }));
    fireEvent.click(await view.findByLabelText("自定义截止"));
    const confirm = view.getByRole("button", { name: "确认授权" });
    expect(confirm).toBeDisabled();
    fireEvent.change(view.getByLabelText("截止时间"), { target: { value: date } });
    expect(confirm).toBeEnabled();
    expect(view.getByRole("group", { name: "本次创作时长" }).querySelector("time")).toHaveAttribute(
      "dateTime",
      new Date(chosen).toISOString()
    );
    fireEvent.click(confirm);
    expect(submit).toHaveBeenCalledOnce();
    expect(submit.mock.calls[0]?.[0]).toMatchObject({ period: { until: new Date(chosen).toISOString() } });
  } finally {
    now.mockRestore();
  }
});

it("告诉作者哪些步骤能启用起草和审阅，选章不自动分享正文，三种成果可一起勾选", async () => {
  const preview: CliPreview = {
    session_id: createUuidV7(),
    assistant: "codex",
    device_name: "本机一号",
    pending_until: new Date(Date.now() + 600000).toISOString()
  };
  planReview(preview);
  const first = createUuidV7();
  const second = createUuidV7();
  const blank = createUuidV7();
  const draft = { kind: "draft" as const, id: first, revision: 4 };
  const menu: SelectionMenu = {
    targets: [
      { id: first, label: "第1章" },
      { id: second, label: "第2章" },
      { id: blank, label: "第3章" }
    ],
    choices: [
      { ref: draft, label: "第1章 · 工作稿" },
      { ref: { kind: "chapter", id: second, revision: 3 }, label: "第2章 · 正式版" }
    ]
  };
  const submit = vi.fn();
  const view = render(editor(menu, submit, true));
  const target = view.getByLabelText("目标章节");
  const choose = (id: string) => fireEvent.change(target, { target: { value: id } });
  const box = (name: string | RegExp) => view.getByRole("checkbox", { name });
  const share = view.getByLabelText("作品分享码");
  expect(share).toHaveAttribute("placeholder", "粘贴外部助手提供的作品分享码");
  expect(view.queryByLabelText("配对码")).toBeNull();
  fireEvent.change(share, { target: { value: "12345678" } });
  expect(share).toHaveAccessibleDescription("作品分享码格式不对，请重新复制完整的作品分享码。");
  fireEvent.change(share, { target: { value: "" } });
  const legacy = box("使用旧版本机前台");
  fireEvent.click(legacy);
  expect(legacy).toBeChecked();
  expect(target).toHaveAccessibleDescription(/勾选.*工作稿或正式版/u);
  expect(box("讨论建议")).toBeEnabled();
  expect(box("整章候选稿")).toBeDisabled();
  expect(box("整章候选稿")).toHaveAccessibleDescription(/目标章节/u);
  expect(box("审阅意见")).toBeDisabled();
  expect(box("审阅意见")).toHaveAccessibleDescription(/目标章节.*工作稿或正式版/u);
  choose(blank);
  expect(box("整章候选稿")).toBeEnabled();
  expect(box("审阅意见")).toHaveAccessibleDescription(/先保存.*工作稿/u);
  choose(first);
  fireEvent.click(view.getByText(/允许阅读的材料 · 已选/u));
  expect(box(/第1章 · 工作稿/u)).not.toBeChecked();
  fireEvent.click(box(/第2章 · 正式版/u));
  expect(box("审阅意见")).toBeDisabled();
  expect(box("审阅意见")).toHaveAccessibleDescription(/勾选.*工作稿或正式版/u);
  fireEvent.click(box(/第2章 · 正式版/u));
  fireEvent.click(box(/第1章 · 工作稿/u));
  for (const name of ["讨论建议", "整章候选稿", "审阅意见"]) fireEvent.click(box(name));
  fireEvent.change(view.getByLabelText("作品分享码"), { target: { value: "A".repeat(43) } });
  fireEvent.change(view.getByLabelText("想请助手做什么"), { target: { value: "请帮我改写开头" } });
  fireEvent.click(view.getByRole("button", { name: "核对授权" }));
  expect(legacy).not.toBeChecked();
  expect(await view.findByText(/本机一号/u)).toBeVisible();
  expect(view.getByText(/讨论建议、整章候选稿、审阅意见/u)).toBeVisible();
  expect(submit).not.toHaveBeenCalled();
  fireEvent.click(view.getByRole("button", { name: "确认授权" }));
  expect(request).toHaveBeenCalledTimes(2);
  expect(submit).toHaveBeenCalledOnce();
  expect(submit.mock.calls[0]?.[0]).toEqual({
    pair_code: "A".repeat(43),
    session_id: preview.session_id,
    expected_grant_id: null,
    chapter_id: first,
    question: "请帮我改写开头",
    materials: [draft],
    allow: ["discussion", "draft", "review_note"]
  });
});

it("同号空梗概按真实卷号和卷名选择，确认前还能逐栏核对原文，提交只带被选版本", async () => {
  planReview();
  const menu = buildMenu([], rules, [], volumes);
  const submit = vi.fn();
  const view = render(editor(menu, submit));
  fireEvent.change(view.getByLabelText("作品分享码"), { target: { value: "A".repeat(43) } });
  fireEvent.change(view.getByLabelText("想请助手做什么"), { target: { value: "帮我看看" } });
  fireEvent.click(view.getByText(/允许阅读的材料 · 已选/u));
  expect(view.getByRole("checkbox", { name: /第1卷.*山海.*第1章安排.*第1版/u })).not.toBeChecked();
  const later = view.getByRole("checkbox", { name: /第5卷.*归途.*第1章安排.*第1版/u });
  const preview = () => {
    const summary = view.getAllByText("预览本章安排").at(-1);
    if (!summary) throw Error("缺少原文");
    fireEvent.click(summary);
    const text = summary.parentElement?.textContent;
    for (const literal of ["原样保留\r\n雨声🌧", "旁观", "少年", "平静", "重逢", "山中来信"])
      expect(text).toContain(literal);
    expect(text).not.toMatch(/不要共享|隐藏对象|author_note|ending_hook/u);
  };
  preview();
  fireEvent.click(later);
  fireEvent.click(view.getByRole("checkbox", { name: "使用旧版本机前台" }));
  fireEvent.click(view.getByRole("button", { name: "核对授权" }));
  expect(await view.findByText(/旧版本机前台无法核对设备与助手/u)).toBeVisible();
  expect(view.getByText(/第5卷.*归途.*第1章安排.*第1版/u)).toBeInTheDocument();
  expect(view.container).not.toHaveTextContent(/山海|不写雨|离别/u);
  preview();
  expect(submit).not.toHaveBeenCalled();
  view.rerender(
    editor(
      buildMenu(
        [],
        rules.map((r) => ({ ...r, revision: 2, detailed_outline: "后来重写" })),
        [],
        volumes
      ),
      submit
    )
  );
  expect(view.getByRole("button", { name: "确认授权" })).toBeDisabled();
  expect(view.container).not.toHaveTextContent(/后来重写|雨声/u);
  view.rerender(editor(menu, submit));
  fireEvent.click(view.getByRole("button", { name: "确认授权" }));
  expect(request).toHaveBeenCalledOnce();
  expect(submit).toHaveBeenCalledOnce();
  expect(submit.mock.calls[0]?.[0]).toEqual({
    pair_code: "A".repeat(43),
    expected_grant_id: null,
    question: "帮我看看",
    allow: [],
    materials: [{ kind: "rule", id: rules[1]?.id, revision: 1 }]
  });
});

it("目录缺卷则拒绝拼错材料，旧版授权不借用新版摘要", () => {
  expect(() => buildMenu([], rules, [], volumes.slice(0, 1))).toThrow();
  const menu = buildMenu([], rules, [], volumes);
  const first = menu.choices[0];
  if (!first) throw Error("缺少安排");
  expect(materialLabel({ ...first.ref, revision: 2 }, menu.choices)).toBe("本章安排 · 第2版");
});
