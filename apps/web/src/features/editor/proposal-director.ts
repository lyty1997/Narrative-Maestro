/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：复用本书主会话，按原章配对委托与回复，查看建议不重复发起写作。
 */

import {
  createUuidV7,
  DirectorMessageCreateResponseSchema,
  type ChapterWorkspace,
  type DirectorMessageResource,
  type TextRange
} from "@narrative-maestro/shared";
import { createIdempotencyKey } from "../../api/idempotency.ts";
import { equalOperationJson, waitForWriteOperation } from "../../api/operation-utils.ts";
import { withQueryReadTimeout } from "../../api/query-cache.ts";
import type { ChapterRoute } from "../chapters/use-chapter-detail.ts";
import {
  DIRECTOR_HISTORY_PAGE_SIZE,
  fetchDirectorMessagesPage,
  sendDirectorMessage
} from "../director/api.ts";
import type { EditorSnapshot } from "./startup.ts";

export const requests = {
  draft: "请为本章起草一版。",
  continue: "请从本章末尾接着写。",
  rewrite: "请改写我选中的文字。",
  discuss: "我们先聊聊这一章，先别动原稿。"
};
export type RequestAction = keyof typeof requests;

export function chapterTurns(rows: readonly DirectorMessageResource[], chapterId: string) {
  const user = new Map(
    rows
      .filter((m) => m.role === "user" && m.workspace?.chapter_id.toLowerCase() === chapterId)
      .map((m) => [m.id, m])
  );
  return rows.flatMap((m) => {
    if (m.role !== "director") return [];
    const question = user.get(m.reply_to_message_id);
    return question?.task_id === m.task_id && question.sequence < m.sequence ? [{ question, reply: m }] : [];
  });
}

export async function readTurns({ projectId }: ChapterRoute, owner: AbortSignal, cursor?: string) {
  return withQueryReadTimeout(owner, (signal) =>
    fetchDirectorMessagesPage(
      { project_id: projectId, limit: DIRECTOR_HISTORY_PAGE_SIZE, ...(cursor ? { cursor } : {}) },
      { signal, traceId: createUuidV7() },
      undefined,
      false,
      true
    )
  );
}

export async function askDirector(
  snapshot: EditorSnapshot,
  action: RequestAction,
  question: string,
  selection: TextRange | undefined,
  owner: AbortSignal,
  guard: () => void
) {
  const workspace: ChapterWorkspace = {
    ...snapshot.baseline,
    kind: "chapter",
    chapter_id: snapshot.scope.chapterId,
    action,
    ...(selection ? { selection, scope: "selection" } : { scope: "chapter" })
  };
  const client_message_id = createUuidV7();
  const content = question.trim() || requests[action];
  const body = { client_message_id, workspace, content, response_mode: "sync" as const };
  const traceId = createUuidV7(),
    idempotencyKey = createIdempotencyKey("director.message.create");
  const raw = await waitForWriteOperation(
    (signal, active) =>
      sendDirectorMessage(snapshot.scope.projectId, body, { traceId, idempotencyKey, signal }, active),
    owner,
    guard
  );
  const { user_message, assistant_message } = DirectorMessageCreateResponseSchema.parse(raw);
  if (
    user_message.id !== client_message_id ||
    user_message.content !== content ||
    !equalOperationJson(user_message.workspace, workspace)
  )
    throw new Error("回信不属于这次请求");
  return [assistant_message, user_message];
}
