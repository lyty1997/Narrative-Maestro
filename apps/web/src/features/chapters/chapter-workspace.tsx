"use client";

/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：把已交付的章节功能装配到详情槽位，保持基础详情与业务面板隔离。
 */

import * as React from "react";
import { AutoReviewPanel } from "../auto-review/auto-review-panel.tsx";
import { EditorSlot } from "../editor/editor-slot.tsx";
import { IntentSidebar } from "../intents/intent-sidebar.tsx";
import { RevertSlot } from "../versions/revert-slot.tsx";
import { WriterPanel } from "../writer/writer-panel.tsx";
import { ChapterDetail, type ChapterDetailSlotProps, type ChapterDetailSlots } from "./chapter-detail.tsx";
import { ReviewerSlot } from "./reviewer-slot.tsx";
import { ChapterWritingProvider } from "./writing-context.tsx";

const slots = {
  writer: WriterPanel,
  autoReview: AutoReviewPanel,
  reviewer: ReviewerSlot,
  versions: RevertSlot,
  editor: (slot: ChapterDetailSlotProps) => <EditorSlot {...slot} Sidebar={IntentSidebar} />
} satisfies ChapterDetailSlots;

export function ChapterWorkspace({ chapterId }: Readonly<{ chapterId: string }>): React.ReactElement {
  return (
    <ChapterWritingProvider chapterId={chapterId}>
      <ChapterDetail chapterId={chapterId} slots={slots} />
    </ChapterWritingProvider>
  );
}
