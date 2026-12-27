/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：在项目 session 缓存中保留已验证的消息证据，直到权威分页缓存接手。
 */

import type { DirectorMessageResource } from "@narrative-maestro/shared";
import type { QueryClient } from "@tanstack/react-query";

import { qk } from "../../api/query-keys.ts";
import { isRetiredSessionQueryClient } from "../../api/session-query-client.ts";
import { DirectorHistory } from "./history.ts";
import type { DirectorHistoryPage } from "./api.ts";
import { DirectorMessageIndex, plainDirectorMessage } from "./message-index.ts";
import type { InfiniteData } from "@tanstack/react-query";
import type { DirectorTurnSnapshot } from "./turn-controller.ts";

export type DirectorMessageEvidence = readonly Readonly<DirectorMessageResource>[];
export const EMPTY_DIRECTOR_MESSAGE_EVIDENCE: DirectorMessageEvidence = Object.freeze([]);

/** 回合 owner 的有效行与分页缓存各有生命周期；只取已验证的 view，不取被拒绝的冲突信封。 */
export function directorTurnMessageEvidence(
  snapshot: DirectorTurnSnapshot | undefined
): DirectorMessageEvidence {
  if (!snapshot) return EMPTY_DIRECTOR_MESSAGE_EVIDENCE;
  const turns = snapshot.turn
    ? [...snapshot.retainedTurns.map(({ turn }) => turn), snapshot.turn]
    : snapshot.retainedTurns.map(({ turn }) => turn);
  return turns.flatMap(({ view, unresolved }) => [
    ...(view.kind === "paired" ? [view.user, view.reply] : view.kind === "pending_reply" ? [view.user] : []),
    ...(unresolved ? [unresolved] : [])
  ]);
}

/** 保持分页原样；失败的 GET 或较早的共享 GET 不能覆盖已验证的 POST/GET 行。 */
export function retainDirectorMessageEvidence(
  client: QueryClient,
  projectId: string,
  messages: DirectorMessageEvidence
): void {
  if (isRetiredSessionQueryClient(client) || messages.length === 0) return;
  const key = qk.directorMessageEvidence(projectId);
  const previous = client.getQueryData<DirectorMessageEvidence>(key) ?? EMPTY_DIRECTOR_MESSAGE_EVIDENCE;
  const index = new DirectorMessageIndex(previous);
  const next = index.merge(messages);
  if (next !== index && !isRetiredSessionQueryClient(client)) client.setQueryData(key, next.messages);
}

/** 只有同一份已提交、没有旧请求在途的分页缓存才能接管证据。 */
export function releaseDirectorMessageEvidence(
  client: QueryClient,
  projectId: string,
  workspace = false
): void {
  if (isRetiredSessionQueryClient(client)) return;
  const queryKey = workspace ? qk.directorWorkspaceMessages(projectId) : qk.directorMessages(projectId);
  const query = client.getQueryCache().find({ queryKey, exact: true });
  if (!query || query.promise) return;
  const data = client.getQueryData<InfiniteData<DirectorHistoryPage, string | null>>(queryKey);
  if (!data) return;
  const key = qk.directorMessageEvidence(projectId);
  const previous = client.getQueryData<DirectorMessageEvidence>(key);
  if (!previous?.length) return;
  const authoritative = new DirectorMessageIndex(new DirectorHistory(data, [], false, workspace).messages);
  // 任一同 ID 异文须继续暴露完整性错误，不能因 ID 相等就丢弃证据。
  authoritative.merge(workspace ? previous : previous.map(plainDirectorMessage));
  const remaining = previous.filter(
    (message) =>
      authoritative.messageById(message.id) === undefined ||
      (!workspace && plainDirectorMessage(message) !== message)
  );
  if (remaining.length !== previous.length && !isRetiredSessionQueryClient(client))
    client.setQueryData(key, Object.freeze(remaining));
}
