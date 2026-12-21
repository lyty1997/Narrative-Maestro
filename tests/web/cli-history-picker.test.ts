// @vitest-environment jsdom

/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：复核从确认页返回、翻页遇到重复问答或来源矛盾时的已选原件。
 */

import { createElement } from "react";
import { fireEvent, render } from "@testing-library/react";
import { it, expect, vi } from "vitest";
import {
  createUuidV7 as uuid,
  SourcedDirectorHistorySchema,
  type CliExecutor
} from "@narrative-maestro/shared";
import { HistoryPicker } from "../../apps/web/src/features/cli/history-picker.tsx";
import { fetchSourcedDirectorPage } from "../../apps/web/src/features/director/api.ts";

vi.mock("../../apps/web/src/features/director/api.ts", () => ({ fetchSourcedDirectorPage: vi.fn() }));
const original = {
  questionId: uuid(),
  answerId: uuid(),
  question: "谁先开口？",
  answer: "守桥人。",
  source: "external_cli",
  executor: "codex"
} as const;
const task_id = uuid();
function page(
  executor: CliExecutor,
  cursor: string | null,
  next_cursor: string | null,
  questionId = original.questionId
) {
  const same = { task_id, source: original.source, executor, created_at: "2026-12-01T10:00:00Z" };
  const data = SourcedDirectorHistorySchema.parse({
    conversation_revision: 2,
    messages: [
      {
        ...same,
        id: original.answerId,
        role: "director",
        content: original.answer,
        reply_to_message_id: questionId,
        client_message_id: null,
        sequence: 2
      },
      {
        ...same,
        id: questionId,
        role: "user",
        content: original.question,
        reply_to_message_id: null,
        client_message_id: questionId,
        sequence: 1
      }
    ]
  });
  return { ...data, cursor, next_cursor };
}

it.each([original.questionId, uuid()])(
  "同一回复被重签或移到另一问题时拒绝覆盖和重复勾选 %#",
  async (questionId) => {
    const read = vi.mocked(fetchSourcedDirectorPage);
    read
      .mockResolvedValueOnce(page("codex", null, "next"))
      .mockResolvedValueOnce(page("antigravity", "next", null, questionId));
    const change = vi.fn();
    const controller = new AbortController();
    const view = render(
      createElement(HistoryPicker, {
        projectId: uuid(),
        selected: [original],
        change,
        owner: { signal: controller.signal, check: vi.fn(), close: vi.fn() }
      })
    );
    try {
      fireEvent.click(view.getByText("预览旧对话"));
      fireEvent.click(await view.findByText("更早的问答"));
      await view.findByRole("alert");
      expect(view.getAllByRole("checkbox")).toHaveLength(1);
      expect(view.getByText("外部助手 · Codex")).toBeTruthy();
      expect(view.queryByText("外部助手 · Antigravity")).toBeNull();
      expect(change).not.toHaveBeenCalled();
    } finally {
      controller.abort();
      view.unmount();
      read.mockReset();
    }
  }
);
