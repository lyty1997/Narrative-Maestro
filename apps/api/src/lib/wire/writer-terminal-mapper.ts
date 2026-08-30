/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：映射 Writer 领域终态与可持久化 SSE 终态快照。
 */

import type { WriterTerminalOutcome } from "@narrative-maestro/core";
import {
  ContentSafetyBlockedParamsSchema,
  WriterSseTerminalSnapshotSchema,
  type WriterErrorPayload,
  type WriterSseTerminalSnapshot
} from "@narrative-maestro/shared";

export function writerTerminalErrorPayload(
  outcome: Extract<WriterTerminalOutcome, { completionStatus: "failed" }>
): WriterErrorPayload {
  return {
    error_code: outcome.error.errorCode,
    params: outcome.error.params,
    retryable: outcome.error.retryable,
    ...(outcome.error.blockedTerms === undefined
      ? {}
      : {
          blocked_terms_truncated: outcome.error.blockedTermsTruncated,
          blocked_terms: outcome.error.blockedTerms.map((term) => ({
            term: term.term,
            category: term.category,
            severity: term.severity,
            positions: term.positions.map((position) => ({
              start: position.start,
              end: position.end
            }))
          }))
        })
  };
}

export function writerTerminalOutcomeToSnapshot(
  outcome: Readonly<WriterTerminalOutcome>
): WriterSseTerminalSnapshot {
  switch (outcome.completionStatus) {
    case "succeeded":
      return WriterSseTerminalSnapshotSchema.parse({
        response_mode: "writer_sse_terminal",
        completion_status: "succeeded",
        task_id: outcome.taskId,
        chapter_id: outcome.chapterId,
        git_ref: outcome.gitRef,
        chapter_revision: outcome.chapterRevision,
        event_id: outcome.eventId,
        usage_event_ids: [...outcome.usageEventIds]
      });
    case "failed":
      return WriterSseTerminalSnapshotSchema.parse({
        response_mode: "writer_sse_terminal",
        completion_status: "failed",
        task_id: outcome.taskId,
        chapter_id: outcome.chapterId,
        usage_event_ids: [...outcome.usageEventIds],
        error: writerTerminalErrorPayload(outcome)
      });
    case "cancelled":
      return WriterSseTerminalSnapshotSchema.parse({
        response_mode: "writer_sse_terminal",
        completion_status: "cancelled",
        task_id: outcome.taskId,
        chapter_id: outcome.chapterId,
        usage_event_ids: [...outcome.usageEventIds],
        ...(outcome.error === undefined
          ? {}
          : {
              error: {
                error_code: outcome.error.errorCode,
                params: outcome.error.params,
                retryable: outcome.error.retryable
              }
            })
      });
  }
}

export function writerTerminalSnapshotToOutcome(value: unknown): WriterTerminalOutcome {
  const snapshot = WriterSseTerminalSnapshotSchema.parse(value);
  switch (snapshot.completion_status) {
    case "succeeded":
      return {
        completionStatus: "succeeded",
        taskId: snapshot.task_id,
        chapterId: snapshot.chapter_id,
        gitRef: snapshot.git_ref,
        chapterRevision: snapshot.chapter_revision,
        eventId: snapshot.event_id,
        usageEventIds: snapshot.usage_event_ids
      };
    case "failed":
      if (snapshot.error.error_code === "content_safety.generated_blocked") {
        const params = ContentSafetyBlockedParamsSchema.parse(snapshot.error.params);
        if (
          snapshot.error.blocked_terms_truncated === undefined ||
          snapshot.error.blocked_terms === undefined
        ) {
          throw new Error("Writer 内容安全终态快照缺少 remediation 字段");
        }
        return {
          completionStatus: "failed",
          taskId: snapshot.task_id,
          chapterId: snapshot.chapter_id,
          usageEventIds: snapshot.usage_event_ids,
          error: {
            errorCode: snapshot.error.error_code,
            params: snapshot.error.params,
            retryable: snapshot.error.retryable,
            blockedTermsCount: params.blocked_terms_count,
            blockedTermsSeverity: params.severity,
            blockedTermsTruncated: snapshot.error.blocked_terms_truncated,
            blockedTerms: snapshot.error.blocked_terms
          }
        };
      }
      return {
        completionStatus: "failed",
        taskId: snapshot.task_id,
        chapterId: snapshot.chapter_id,
        usageEventIds: snapshot.usage_event_ids,
        error: {
          errorCode: snapshot.error.error_code,
          params: snapshot.error.params,
          retryable: snapshot.error.retryable,
          ...(snapshot.error.blocked_terms === undefined
            ? {}
            : { blockedTerms: snapshot.error.blocked_terms })
        }
      };
    case "cancelled":
      return {
        completionStatus: "cancelled",
        taskId: snapshot.task_id,
        chapterId: snapshot.chapter_id,
        usageEventIds: snapshot.usage_event_ids,
        ...(snapshot.error === undefined
          ? {}
          : {
              error: {
                errorCode: snapshot.error.error_code,
                params: snapshot.error.params,
                retryable: snapshot.error.retryable
              }
            })
      };
  }
}
