// @vitest-environment jsdom

/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：拒绝跨章、错版本和不同依据的原件，核实已存空稿与没有手稿的撤销差异。
 */

import { createElement } from "react";
import { render, fireEvent } from "@testing-library/react";
import { setupEditorDialogs } from "../helpers/editor-dialog.ts";
import { ProposalPreview } from "../../apps/web/src/features/editor/proposal-preview.tsx";
import { it, expect, vi } from "vitest";
import { AdoptionHistory } from "../../apps/web/src/features/editor/adoption-history.tsx";
import { adoptedDraft } from "../../apps/web/src/features/cli/history-api.ts";
import { readLatest, readCandidate } from "../../apps/web/src/features/editor/proposal-api.ts";
import {
  createUuidV7 as uuid,
  ChapterWorkbenchSchema,
  SavedMaterialSchema,
  WritingResourceSchema
} from "@narrative-maestro/shared";
import {
  asCandidate,
  canUndo,
  readOriginal,
  compareCandidate,
  type Candidate
} from "../../apps/web/src/features/editor/proposal-model.ts";
import { DraftFixture } from "../helpers/draft-sync.ts";
import { draftSamples as d } from "../helpers/draft-fixture.ts";
import { official } from "../helpers/editor-startup.ts";
import { partition } from "../helpers/local-drafts.ts";

function sample(content: string | null = "") {
  const last = {
    adoption_id: uuid(),
    writing_id: uuid(),
    before_version_id: uuid(),
    chapter_revision: 7,
    draft_revision: 4
  };
  const chapter_id = partition.chapterId;
  const current = ChapterWorkbenchSchema.parse({
    project_id: partition.projectId,
    chapter_id,
    chapter_revision: 7,
    catalog_revision: 1,
    story_order_revision: 1,
    git_ref: d.known.draft_base_git_ref,
    current_version_id: uuid(),
    draft: d.known,
    last_adoption: last,
    approval: null,
    pending_reason: "not_approved",
    review: null,
    report: null,
    unresolved: []
  });
  const original = {
    chapter_id,
    version_id: current.current_version_id,
    chapter_revision: 7,
    draft_revision: 3,
    git_ref: current.git_ref,
    content: content ?? official,
    has_unpublished_draft: content !== null,
    draft_session_id: content !== null ? uuid() : null,
    draft_base_chapter_revision: content !== null ? 7 : null,
    draft_base_git_ref: content !== null ? current.git_ref : null
  };
  const detail = {
    id: last.before_version_id,
    kind: "manuscript",
    material_id: chapter_id,
    revision: 3,
    chapter_id,
    chapter_revision: 7,
    catalog_revision: 1,
    operation: "before_replace",
    source: "author",
    name: null,
    snapshot_id: uuid(),
    created_at: new Date().toISOString(),
    restorable: true,
    original,
    source_ranges: original.content
      ? [{ start: 0, end: Array.from(original.content).length, source: "unknown" }]
      : []
  };
  return { last, current, original, detail };
}

it.each(["", null, "门🔑后\r\n"])("撤销区分已有空稿、仅有正式版与原稿 %#", async (content) => {
  const f = new DraftFixture();
  try {
    const sync = await f.open(d.known);
    const { current, detail } = sample(content);
    const old = readOriginal(current, SavedMaterialSchema.parse(detail));
    expect(old.origin).toBe(content !== null ? "draft" : "published");
    expect(canUndo(f.state, old)).toBe(true);
    sync.change("别处的新内容");
    expect(canUndo(f.state, old)).toBe(false);
    sync.change(d.known.draft_content_temp);
    expect(canUndo(f.state, old)).toBe(false);
    await sync.force(f.edit);
    expect(canUndo(f.state, old)).toBe(false);
  } finally {
    f.close();
  }
});

it("只读建议用键盘跨过完整图形和换行，反向选择及边界均不越过文本框", async () => {
  const f = new DraftFixture();
  try {
    await f.open(d.known);
    const text = "门🔑后\r\n春e\u0301。";
    const view = render(
      createElement(ProposalPreview, {
        candidate: {
          chapterId: partition.chapterId,
          ref: { writing_id: uuid() },
          mode: "draft",
          text,
          basis: f.state.snapshot.baseline,
          applicable: true
        },
        state: f.state,
        enabled: true,
        current: () => true,
        dismiss: vi.fn(),
        accept: vi.fn()
      })
    );
    try {
      const field = view.getByLabelText("建议正文");
      if (!(field instanceof HTMLTextAreaElement)) throw new Error("未取得建议");
      expect(field.readOnly).toBe(true);
      field.focus();
      const key = (key: string, shiftKey = false, ctrlKey = false) =>
        fireEvent.keyDown(field, { key, shiftKey, ctrlKey });
      const range = () => [field.selectionStart, field.selectionEnd];
      field.setSelectionRange(0, 0);
      key("ArrowLeft", true);
      expect(range()).toEqual([0, 0]);
      key("ArrowRight");
      key("ArrowRight", true);
      expect(range()).toEqual([1, 3]);
      key("ArrowRight");
      expect(range()).toEqual([3, 3]);
      key("End");
      expect(range()).toEqual([4, 4]);
      key("ArrowRight");
      key("Home");
      expect(range()).toEqual([5, 5]);
      key("End", false, true);
      key("ArrowRight");
      expect(range()).toEqual([9, 9]);
      key("ArrowLeft", true);
      key("ArrowLeft", true);
      expect(range()).toEqual([6, 9]);
      key("ArrowRight", true);
      expect(range()).toEqual([8, 9]);
      key("Home", false, true);
      expect(range()).toEqual([0, 0]);
      expect(field.value).toBe("门🔑后\n春e\u0301。");
    } finally {
      view.unmount();
    }
  } finally {
    f.close();
  }
});

it("校验同一原件身份与采纳依据，防止混用其它历史条目、正式版或来源未知的旧稿", () => {
  const { last, current, detail, original } = sample("采纳之前。");
  for (const change of [
    { id: uuid() },
    { operation: "manual" },
    { original: { ...original, version_id: uuid() } },
    { original: { ...original, git_ref: "c".repeat(40) } },
    { original: { ...original, draft_base_chapter_revision: null, draft_base_git_ref: null } }
  ]) {
    const item = SavedMaterialSchema.parse({ ...detail, ...change });
    expect(() => readOriginal(current, item)).toThrow(/原稿/u);
  }
  for (const forged of [
    { draft_revision: 5 },
    { chapter_revision: 8 },
    { start: 1 },
    { draft_revision: 1 }
  ]) {
    expect(
      ChapterWorkbenchSchema.safeParse({ ...current, last_adoption: { ...last, ...forged } }).success
    ).toBe(false);
  }
  const prior = SavedMaterialSchema.parse(detail);
  expect(() => readOriginal({ ...current, chapter_id: uuid() }, prior)).toThrow();
  expect(() => readOriginal({ ...current, last_adoption: { ...last, draft_revision: 3 } }, prior)).toThrow();
  // 后来又定稿，拿到旧原件仍可对照。
  expect(
    readOriginal(
      { ...current, chapter_revision: 8, git_ref: "f".repeat(40), current_version_id: uuid() },
      prior
    ).content
  ).toBe("采纳之前。");
});

it.each([
  ["continue", "continue"],
  ["auto", "continue"],
  ["auto", "draft"],
  ["draft", "draft"],
  ["auto", "rewrite"]
] as const)("选段取材的 %s 按实际动作 %s 确定采纳位置", async (action, mode) => {
  const f = new DraftFixture();
  try {
    const text = "门🔑后\r\n";
    await f.open({ ...d.known, draft_content_temp: text });
    const selection = { start: 1, end: 2 };
    const chapter_id = partition.chapterId;
    const candidate = asCandidate(
      WritingResourceSchema.parse({
        writing_id: uuid(),
        chapter_id,
        action: mode,
        basis: {
          workspace: {
            kind: "chapter",
            chapter_id,
            action,
            scope: "selection",
            selection,
            ...f.state.snapshot.baseline
          },
          stage: "OUTLINE",
          current_version_id: uuid(),
          has_draft: true,
          story_order_revision: null,
          plan: null,
          outlines: [],
          previous: [],
          report_id: null
        },
        status: "ready",
        usage_mode: "apply",
        text: "雪🦊影"
      })
    );
    if (!candidate) throw new Error("缺少写作候选");
    const whole = { start: 0, end: 5 };
    if (mode === "rewrite") {
      expect(compareCandidate(f.state, candidate, selection, whole)).toBeNull();
      expect(compareCandidate(f.state, candidate, selection, selection)?.content).toBe("门🦊后\r\n");
      return;
    }
    const end = { start: 5, end: 5 };
    if (mode === "continue") {
      expect(compareCandidate(f.state, candidate, selection, end)).toMatchObject({
        action: "insert",
        target: end,
        content: text + "🦊"
      });
      expect(compareCandidate(f.state, candidate, selection, selection)).toBeNull();
      expect(compareCandidate(f.state, candidate, selection, { start: 1, end: 1 })).toBeNull();
    }
    const accept = vi.fn();
    const view = render(
      createElement(ProposalPreview, {
        candidate,
        state: f.state,
        enabled: true,
        current: () => true,
        dismiss: vi.fn(),
        accept
      })
    );
    try {
      fireEvent.click(view.getByRole("button", { name: "对比原稿" }));
      fireEvent.click(view.getByRole("button", { name: "采用到工作稿" }));
      expect(accept).toHaveBeenCalledWith(
        expect.objectContaining({
          action: mode === "draft" ? "replace" : "insert",
          target: mode === "draft" ? whole : end,
          content: mode === "draft" ? "雪🦊影" : text + "雪🦊影"
        })
      );
    } finally {
      view.unmount();
    }
  } finally {
    f.close();
  }
});

it("只按委托时的原区间替换。异章、过期、仅可对比、续写不在末尾均不可用", async () => {
  const f = new DraftFixture();
  try {
    const sync = await f.open({ ...d.known, draft_content_temp: "雨停了。雨停了。" });
    const target = { start: 4, end: 8 },
      part = { start: 1, end: 2 };
    const candidate: Candidate = {
      ref: { writing_id: uuid() },
      basis: f.state.snapshot.baseline,
      mode: "rewrite",
      applicable: true,
      chapterId: partition.chapterId,
      text: "雪🦊影",
      target
    };
    const run = (extra: Partial<Candidate> = {}) =>
      compareCandidate(f.state, { ...candidate, ...extra }, part, target);
    expect(run()?.content).toBe("雨停了。🦊");
    expect(run({ target: { start: 0, end: 4 } })).toBeNull();
    expect(run({ chapterId: uuid() })).toBeNull();
    expect(run({ mode: "continue" })).toBeNull();
    expect(run({ basis: { ...candidate.basis, draft_revision: 3 } })).toBeNull();
    expect(run({ applicable: false })).toBeNull();
    sync.change("新");
    expect(run()).toBeNull();
  } finally {
    f.close();
  }
});

vi.mock("../../apps/web/src/features/cli/history-api.ts", () => ({ adoptedDraft: vi.fn() }));
vi.mock("../../apps/web/src/features/editor/proposal-api.ts", () => ({
  readLatest: vi.fn(),
  readCandidate: vi.fn().mockResolvedValue({ usage_mode: "none" })
}));

it("首次从空白起稿再有正式版，回看仍按采纳前原件说明，不用现在的正式版推定当时的起点", async () => {
  const { current, original, detail } = sample(null);
  const before = SavedMaterialSchema.parse({
    ...detail,
    original: { ...original, version_id: null, git_ref: null, content: null },
    source_ranges: []
  });
  const old = readOriginal({ ...current, chapter_revision: 8 }, before);
  const f = new DraftFixture();
  try {
    const sync = await f.open(d.known);
    vi.mocked(readLatest).mockResolvedValueOnce(old);
    const view = render(
      createElement(AdoptionHistory, { state: f.state, owner: sync.signal, enabled: true, undo: vi.fn() })
    );
    try {
      await view.findByText(/稿件已有更新/u);
      expect(view.queryByText(/当时从正式版开始/u)).toBeNull();
      expect(view.getByText(/当时还没有工作稿/u)).toBeTruthy();
      expect(view.queryByRole("button", { name: "撤销这次采纳" })).toBeNull();
    } finally {
      view.unmount();
    }
  } finally {
    f.close();
  }
});

it("关闭本机协作后仍能找回原稿且不向站内或外部请求建议内容", async () => {
  const f = new DraftFixture();
  try {
    const sync = await f.open(d.known);
    const { current, detail, last } = sample("原句");
    const old = readOriginal(
      {
        ...current,
        last_adoption: {
          adoption_id: last.adoption_id,
          before_version_id: last.before_version_id,
          chapter_revision: last.chapter_revision,
          draft_revision: last.draft_revision,
          cli_contribution_id: uuid()
        }
      },
      SavedMaterialSchema.parse(detail)
    );
    const undo = vi.fn();
    vi.mocked(readLatest).mockResolvedValueOnce(old);
    vi.mocked(readCandidate).mockClear();
    const view = render(
      createElement(AdoptionHistory, { state: f.state, owner: sync.signal, enabled: true, undo })
    );
    try {
      await view.findByText(/重新开启外部助手/u);
      expect(readCandidate).not.toHaveBeenCalled();
      expect(adoptedDraft).not.toHaveBeenCalled();
      expect(view.queryByText("当时选用的建议")).toBeNull();
      fireEvent.click(view.getByRole("button", { name: "撤销这次采纳" }));
      expect(undo).toHaveBeenCalledWith(old);
    } finally {
      view.unmount();
    }
  } finally {
    f.close();
  }
});
setupEditorDialogs();

it("指定位置后不猜插入点。作者可以明确选开头，重新打开选择框不能沿用旧位置", async () => {
  const f = new DraftFixture();
  try {
    await f.open({ ...d.known, draft_content_temp: "门🔑后" });
    const candidate: Candidate = {
      chapterId: partition.chapterId,
      ref: { writing_id: uuid() },
      mode: "draft",
      text: "雨",
      basis: f.state.snapshot.baseline,
      applicable: true
    };
    const accept = vi.fn();
    const view = render(
      createElement(ProposalPreview, {
        candidate,
        state: f.state,
        enabled: true,
        current: () => true,
        dismiss: vi.fn(),
        accept
      })
    );
    try {
      const choose = view.getByLabelText("指定放入原稿的位置");
      const compare = view.getByRole("button", { name: "对比原稿" });
      fireEvent.click(choose);
      fireEvent.click(compare);
      expect(view.queryByRole("dialog")).toBeNull();
      const area = view.getByLabelText("选择放入位置");
      if (!(area instanceof HTMLTextAreaElement)) throw new Error("未显示原稿");
      area.setSelectionRange(1, 3);
      fireEvent.click(area);
      fireEvent.click(compare);
      // 对比的是替换钥匙，确认前原稿光标已移至开头，需要重新对比。
      area.setSelectionRange(0, 0);
      fireEvent.click(view.getByRole("button", { name: "采用到工作稿" }));
      expect(accept).not.toHaveBeenCalled();
      expect(view.getByText(/文字或选择有变化/u)).toBeTruthy();
      fireEvent.click(area);
      fireEvent.click(compare);
      fireEvent.click(view.getByRole("button", { name: "采用到工作稿" }));
      expect(accept).toHaveBeenCalledWith(
        expect.objectContaining({ action: "insert", content: "雨门🔑后", target: { start: 0, end: 0 } })
      );
      fireEvent.click(choose);
      fireEvent.click(choose);
      fireEvent.click(compare);
      expect(view.queryByRole("dialog")).toBeNull();
      expect(accept).toHaveBeenCalledTimes(1);
    } finally {
      view.unmount();
    }
  } finally {
    f.close();
  }
});
