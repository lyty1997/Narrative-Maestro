/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：绑定章节槽位生命周期，点击时重新读取规则和章节并委托生成操作。
 */

import { useQueryClient } from "@tanstack/react-query";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { presentApiError } from "../../api/errors.ts";
import { qk } from "../../api/query-keys.ts";
import type { ChapterDetailSlotProps } from "../chapters/chapter-detail.tsx";
import { canReadDraft } from "../chapters/draft-basis.ts";
import {
  ChapterReadBehindError,
  hasConflictingChapterBody,
  readCurrentChapterDetail,
  useChapterDetail
} from "../chapters/use-chapter-detail.ts";
import { useChapterPlan } from "../rules/chapter-plan.ts";
import { deriveWriterAction, prepareWriterOperation, type WriterOperation } from "./action.ts";
import { canStartWriter, IDLE_WRITER, readWriterChapter, WriterFlow, type WriterView } from "./flow.ts";

export function useWriterBody({
  projectId,
  chapter,
  interactive
}: ChapterDetailSlotProps): Pick<
  ReturnType<typeof useChapterDetail>,
  "isPending" | "error" | "publishedVersion"
> & { readonly retry: () => void; readonly conflict: boolean } {
  const client = useQueryClient();
  const chapterId = chapter.id.toLowerCase();
  const current = useChapterDetail(projectId, chapterId, true);
  const conflict = hasConflictingChapterBody(client, chapter);
  return {
    ...current,
    conflict,
    retry: () => {
      if (!interactive) return;
      // 两个模式可因焦点、审核交接而单独刷新。版本矛盾时无法只凭一侧断定应保留哪个提交。
      if (conflict || current.publishedVersion || current.error instanceof ChapterReadBehindError)
        void client.refetchQueries({ queryKey: qk.chapterRoot(chapterId), type: "active" });
      else void current.refetch();
    }
  };
}

interface WriterPanelModel {
  readonly view: WriterView;
  readonly offerRule: boolean;
  readonly showBody: boolean;
  readonly canRecover: boolean;
  readonly background: boolean;
  readonly generate: (operation: WriterOperation) => void;
  readonly stop: () => void;
  readonly refresh: () => void;
  readonly resumeCheck: () => void;
}

export function useWriter({
  projectId,
  chapter,
  interactive,
  allowWriterRecovery,
  onWriterReceivingChange
}: ChapterDetailSlotProps): WriterPanelModel {
  const client = useQueryClient();
  const chapterId = chapter.id.toLowerCase();
  const [view, setView] = useState(IDLE_WRITER);
  const ref = useRef<WriterFlow | null>(null);
  const source = { projectId, chapterId, chapter, plan: undefined, interactive: true };
  const entry = deriveWriterAction(source);
  const background = entry.kind === "streaming";
  const ready = canStartWriter(view);
  const canRecover =
    (view.phase === "unknown" || view.phase === "rejected") && (interactive || allowWriterRecovery === true);
  // 只有实际持有本地读者的面板需要让父槽位保留停止按钮。后台生成状态本身不提供该能力。
  useLayoutEffect(() => {
    if (!view.receiving || !onWriterReceivingChange) return;
    onWriterReceivingChange(true);
    return () => {
      onWriterReceivingChange(false);
    };
  }, [view.receiving, onWriterReceivingChange]);
  useLayoutEffect(() => {
    const flow = new WriterFlow(client, { projectId, chapterId }, setView);
    ref.current = flow;
    setView(IDLE_WRITER);
    return () => {
      ref.current = null;
      flow.dispose();
    };
  }, [client, projectId, chapterId]);
  useEffect(() => {
    if (!background || !interactive || !ready) return;
    const snapshot = readCurrentChapterDetail(client, { projectId, chapterId }, false);
    if (snapshot?.revision === chapter.revision) ref.current?.observeBackground();
  }, [background, chapter.revision, projectId, chapterId, client, interactive, ready]);
  return {
    view,
    background,
    canRecover,
    // 刷新会清空本页生成记录。已作决定的章节和暂停的任务仍能按登记版本阅读，
    // 不从工作稿补正文。待作者审核时只由审核区读正文，后台观察仍只轮询元数据。
    showBody:
      chapter.status !== "USER_REVIEW" &&
      chapter.git_ref !== null &&
      (view.phase === "saved" ||
        view.phase === "failed" ||
        (view.phase === "idle" &&
          (chapter.status === "APPROVED" ||
            chapter.status === "BLOCKED" ||
            chapter.status === "REVISING" ||
            (chapter.status === "DRAFTING" && chapter.draft_substate === "paused")))),
    offerRule: entry.kind === "unavailable" && entry.reason === "rule" && ready,
    generate: (operation) => {
      if (interactive) ref.current?.generate(operation);
    },
    stop: () => {
      // 仅由当前流的持有者判断能否本地停止，不依赖章节写入资格。
      ref.current?.stopReceiving();
    },
    refresh: () => {
      if (canRecover) ref.current?.refresh();
    },
    resumeCheck: () => {
      if (canRecover) ref.current?.continue();
    }
  };
}

type WriterEntryModel =
  | { readonly kind: "pending" }
  | { readonly kind: "error"; readonly message: string; readonly refresh: () => void }
  | { readonly kind: "missing"; readonly message: string }
  | {
      readonly kind: "action";
      readonly label: string;
      readonly revision: number;
      readonly start: () => void;
      readonly changed: boolean;
    };

export function useWriterEntry(
  { projectId, chapter, interactive }: ChapterDetailSlotProps,
  generate: (operation: WriterOperation) => void
): WriterEntryModel {
  const [changed, setChanged] = useState(false);
  const client = useQueryClient();
  const rules = useChapterPlan(chapter);
  const chapterId = chapter.id.toLowerCase();
  if (rules.isPending || rules.isFetching) return { kind: "pending" };
  if (rules.isError || !rules.plan)
    return {
      kind: "error",
      message: rules.isError ? presentApiError(rules.error).message : "本章安排已变化，请刷新。",
      refresh: () => {
        void rules.refetch();
      }
    };
  const source = { projectId, chapterId, chapter, interactive: true, plan: rules.plan };
  const action = deriveWriterAction(source);
  if (action.kind !== "ready") {
    const lead =
      canReadDraft(chapter) && chapter.status !== "DRAFTING"
        ? "可以先自己写。想请助手生成正文时，再到"
        : "想请助手生成正文时，请先到";
    return {
      kind: "missing",
      message:
        action.kind === "unavailable" && action.reason === "empty_outline"
          ? `${lead}“章节安排”补充第 ${chapter.chapter_number} 章写什么。`
          : `${lead}“章节安排”用几句话安排第 ${chapter.chapter_number} 章写什么。`
    };
  }
  return {
    kind: "action",
    label: action.label,
    revision: action.basis.ruleRevision,
    changed,
    start: () => {
      if (!interactive) return;
      const prepared = prepareWriterOperation(action, {
        projectId,
        chapterId,
        interactive,
        chapter: readWriterChapter(client, { projectId, chapterId }),
        plan: rules.readCurrent()
      });
      setChanged(prepared.kind === "blocked");
      if (prepared.kind === "start") generate(prepared.operation);
    }
  };
}
