/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：负责 Director 主会话消息与同步 turn 结果到共享 wire DTO 的稳定映射。
 */

import {
  DirectorMessageCreateResponseSchema,
  DirectorMessageResourceSchema
} from "@narrative-maestro/shared";
import type { DirectorMessageCreateResponse, DirectorMessageResource } from "@narrative-maestro/shared";

import type { ConversationMessageRecord, DirectorTurnResult } from "@narrative-maestro/core";

export function conversationMessageRecordToResource(
  message: Readonly<ConversationMessageRecord>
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
          client_message_id: message.id,
          reply_to_message_id: null
        }
      : {
          ...common,
          role: "director",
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
    user_message: conversationMessageRecordToResource(result.userMessage),
    assistant_message: conversationMessageRecordToResource(result.assistantMessage),
    task_id: result.taskId
  });
}
