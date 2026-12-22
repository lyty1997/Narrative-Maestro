/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：复用本书主会话，按原章配对委托与回复，查看建议不重复发起写作。
 */

import type { ChapterWorkspace, DirectorMessageResource, TextRange } from "@narrative-maestro/shared";
import { useMemo } from "react";
import {
  canSendDirectorTurn,
  canStartExplicitDirectorTurn,
  hasUnownedPendingDirectorMessage,
  visibleDirectorTurns
} from "../director/chat-model.ts";
import { DirectorMessageIndex } from "../director/message-index.ts";
import {
  useProjectTurn,
  useSessionDirectorDraft,
  useSettleDirectorInput
} from "../director/use-project-turn.ts";
import { useDirectorHistory } from "../director/use-director-history.ts";
import type { EditorSnapshot } from "./startup.ts";

export const requests = {
  draft: "请为本章起草一版。",
  continue: "请从本章末尾接着写。",
  rewrite: "请改写我选中的文字。",
  discuss: "我们先聊聊这一章，先别动原稿。"
};
export type RequestAction = keyof typeof requests;

export function chapterTurns(rows: readonly DirectorMessageResource[], chapterId: string) {
  const index = new DirectorMessageIndex(rows);
  return index.messages.flatMap((question) => {
    if (question.role !== "user" || question.workspace?.chapter_id.toLowerCase() !== chapterId) return [];
    return [{ question, reply: index.replyToUser(question.id) }];
  });
}

export function chapterWorkspace(
  snapshot: EditorSnapshot,
  action: RequestAction,
  selection: TextRange | null
): ChapterWorkspace {
  return {
    ...snapshot.baseline,
    kind: "chapter",
    chapter_id: snapshot.scope.chapterId,
    action,
    ...(selection ? { selection, scope: "selection" } : { scope: "chapter" })
  };
}

export function useChapterDirector({ projectId, chapterId }: EditorSnapshot["scope"]) {
  const { controller, snapshot } = useProjectTurn(projectId);
  const { value, update } = useSessionDirectorDraft(projectId, chapterId);
  useSettleDirectorInput(snapshot, value, update, chapterId);
  const history = useDirectorHistory(projectId, snapshot, "workspace");
  const turns = useMemo(
    () => chapterTurns(history.history?.messages ?? [], chapterId),
    [history.history, chapterId]
  );
  const local = visibleDirectorTurns(snapshot).filter(
    ({ turn }) => turn.intent.body.workspace?.chapter_id === chapterId
  );
  const pending = hasUnownedPendingDirectorMessage(history.history, snapshot);
  const explicitId = canStartExplicitDirectorTurn(snapshot)
    ? snapshot.turn?.intent.body.client_message_id
    : pending && canSendDirectorTurn(snapshot)
      ? history.history?.messages.findLast((m) => m.role === "user")?.id
      : undefined;
  return {
    controller,
    snapshot,
    history,
    turns,
    local,
    ordinary: !pending && canSendDirectorTurn(snapshot),
    // 仅本次待确认的提问可以复用一次“另开一轮”的明确选择。
    explicitId,
    content: value?.value ?? "",
    write: (content: string) => {
      update((previous) => ({ value: content, submitted: previous?.submitted ?? null }));
    },
    submitted: (key: NonNullable<typeof snapshot.turn>["intent"]["key"]) => {
      update((previous) => {
        const content = value?.value ?? "";
        const actual = previous ?? { value: "", submitted: null };
        return actual.value === content ? { ...actual, submitted: { key, original: content } } : actual;
      });
    }
  };
}
