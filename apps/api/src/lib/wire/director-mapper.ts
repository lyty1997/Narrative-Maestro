/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：负责 Director 主会话消息与同步 turn 结果到共享 wire DTO 的稳定映射。
 */

import {
  WritingResourceSchema,
  DirectorMessageCreateResponseSchema,
  DirectorMessageResourceSchema,
  DirectorSideMessageCreateResponseSchema,
  DirectorSideMessageResourceSchema,
  DirectorSideThreadResourceSchema
} from "@narrative-maestro/shared";
import type {
  WritingResource,
  DirectorMessageCreateResponse,
  DirectorMessageResource,
  DirectorSideMessageCreateResponse,
  DirectorSideMessageResource,
  DirectorSideThreadResource
} from "@narrative-maestro/shared";

import type {
  WritingView,
  ChapterWorkspaceInput,
  ConversationMessageRecord,
  DirectorSideMessageRecord,
  DirectorSideMessageResult,
  DirectorSideThreadSnapshot,
  DirectorTurnResult
} from "@narrative-maestro/core";

function workspaceToResource(w: ChapterWorkspaceInput) {
  return {
    kind: w.kind,
    chapter_id: w.chapterId,
    chapter_revision: w.chapterRevision,
    base_git_ref: w.baseGitRef,
    draft_revision: w.draftRevision,
    action: w.action,
    scope: w.scope,
    ...(w.selection ? { selection: w.selection } : {})
  };
}
export function writingToResource(view: WritingView): WritingResource {
  const { basis } = view;
  return WritingResourceSchema.parse({
    writing_id: view.id,
    chapter_id: view.chapterId,
    action: view.action,
    status: view.status,
    usage_mode: view.usageMode,
    basis: {
      workspace: workspaceToResource(basis.workspace),
      stage: basis.stage,
      current_version_id: basis.versionId,
      has_draft: basis.hasDraft,
      story_order_revision: basis.storyOrderRevision,
      plan: basis.plan
        ? { rule_id: basis.plan.id, revision: basis.plan.revision, link_id: basis.plan.linkId }
        : null,
      outlines: basis.outlines.map(({ id, revision }) => ({ id, revision })),
      previous: basis.previous.map((c) => ({
        chapter_id: c.id,
        version_id: c.versionId,
        git_ref: c.gitRef,
        decision_id: c.decisionId
      })),
      report_id: basis.reportId
    },
    ...(view.status === "failed" ? { error_code: view.errorCode } : {}),
    ...(view.usageMode !== "none"
      ? {
          text: view.text,
          ...(view.plan.chapterPlan ? { chapter_plan: view.plan.chapterPlan } : {}),
          ...(view.plan.outline ? { outline: view.plan.outline } : {})
        }
      : {})
  });
}

export function conversationMessageRecordToResource(
  message: Readonly<ConversationMessageRecord>,
  includeWorkspace = false
): DirectorMessageResource {
  const common = {
    id: message.id,
    sequence: message.sequence,
    content: message.content,
    task_id: message.taskId,
    created_at: message.createdAt.toISOString()
  };
  return DirectorMessageResourceSchema.parse(
    message.role === "user"
      ? {
          ...common,
          role: "user",
          ...(includeWorkspace && message.workspaceContext
            ? { workspace: workspaceToResource(message.workspaceContext.workspace) }
            : {}),
          client_message_id: message.id,
          reply_to_message_id: null
        }
      : {
          ...common,
          role: "director",
          ...(includeWorkspace && message.proposal
            ? { proposal: { kind: message.proposal.kind, writing_id: message.proposal.writingId } }
            : {}),
          client_message_id: null,
          reply_to_message_id: message.replyToMessageId
        }
  );
}

export function directorTurnResultToResponse(
  result: Readonly<DirectorTurnResult>
): DirectorMessageCreateResponse {
  return DirectorMessageCreateResponseSchema.parse({
    mode: "sync",
    user_message: conversationMessageRecordToResource(result.userMessage, true),
    assistant_message: conversationMessageRecordToResource(result.assistantMessage, true),
    task_id: result.taskId
  });
}

export function directorSideMessageToResource(
  message: Readonly<DirectorSideMessageRecord>
): DirectorSideMessageResource {
  return DirectorSideMessageResourceSchema.parse({
    id: message.id,
    sequence: message.sequence,
    role: message.role,
    content: message.content,
    client_message_id: message.clientMessageId,
    task_id: message.taskId,
    reply_to_message_id: message.replyToMessageId,
    created_at: message.createdAt.toISOString()
  });
}

export function directorSideThreadToResource(
  thread: Readonly<DirectorSideThreadSnapshot>
): DirectorSideThreadResource {
  return DirectorSideThreadResourceSchema.parse({
    id: thread.id,
    project_id: thread.projectId,
    anchor: {
      message_id: thread.anchorMessageId,
      sequence: thread.anchorSequence
    },
    revision: thread.revision,
    status: thread.activeTurn === null ? "open" : "running",
    messages: thread.messages.map(directorSideMessageToResource),
    active_turn:
      thread.activeTurn === null
        ? null
        : {
            client_message_id: thread.activeTurn.clientMessageId,
            content: thread.activeTurn.content,
            task_id: thread.activeTurn.taskId,
            attempt_no: thread.activeTurn.attemptNo,
            started_at: thread.activeTurn.startedAt.toISOString()
          },
    created_at: thread.createdAt.toISOString(),
    expires_at: thread.expiresAt.toISOString()
  });
}

export function directorSideMessageResultToResponse(
  result: Readonly<DirectorSideMessageResult>
): DirectorSideMessageCreateResponse {
  return DirectorSideMessageCreateResponseSchema.parse({
    mode: "sync",
    side_thread_id: result.sideThreadId,
    side_thread_revision: result.sideThreadRevision,
    user_message: directorSideMessageToResource(result.userMessage),
    assistant_message: directorSideMessageToResource(result.assistantMessage),
    task_id: result.taskId
  });
}
