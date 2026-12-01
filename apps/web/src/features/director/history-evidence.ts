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
import { DirectorMessageIndex } from "./message-index.ts";
import type { InfiniteData } from "@tanstack/react-query";

export type DirectorMessageEvidence = readonly Readonly<DirectorMessageResource>[];
export const EMPTY_DIRECTOR_MESSAGE_EVIDENCE: DirectorMessageEvidence = Object.freeze([]);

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
export function releaseDirectorMessageEvidence(client: QueryClient, projectId: string): void {
  if (isRetiredSessionQueryClient(client)) return;
  const query = client.getQueryCache().find({ queryKey: qk.directorMessages(projectId), exact: true });
  if (!query || query.promise) return;
  const data = client.getQueryData<InfiniteData<DirectorHistoryPage, string | null>>(
    qk.directorMessages(projectId)
  );
  if (!data) return;
  const key = qk.directorMessageEvidence(projectId);
  const previous = client.getQueryData<DirectorMessageEvidence>(key);
  if (!previous?.length) return;
  const authoritative = new DirectorMessageIndex(new DirectorHistory(data).messages);
  // 任一同 ID 异文须继续暴露完整性错误，不能因 ID 相等就丢弃证据。
  authoritative.merge(previous);
  const remaining = previous.filter((message) => authoritative.messageById(message.id) === undefined);
  if (remaining.length !== previous.length && !isRetiredSessionQueryClient(client))
    client.setQueryData(key, Object.freeze(remaining));
}
