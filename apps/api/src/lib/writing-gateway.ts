/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：通过计量网关执行一次受控候选请求，完整流与终态一致才交回。
 */

import { WritingError, type WritingGateway } from "@narrative-maestro/core";
import { LlmGatewayError, type LlmGateway } from "@narrative-maestro/llm";

export function writingGateway(gateway: LlmGateway): WritingGateway {
  const taskKind = "writer_proposal" as const;
  return {
    plan: () => gateway.planCall({ taskKind }),
    async write({ task, guard, signal, ...request }) {
      const { tenantId, userId, projectId, chapterId } = task;
      let chunks = 0;
      let text = "";
      try {
        const result = await gateway.callStream(
          { tenantId, userId, projectId, chapterId },
          {
            ...request,
            taskKind,
            taskId: task.writerTaskId,
            traceId: task.traceId
          },
          {
            onEvent(event) {
              if (event.type === "content") {
                chunks++;
                text += event.text;
              }
            }
          },
          { executionSignal: signal, writingAttempt: guard }
        );
        const final = result.finalAttempt;
        if (final.finishReason === "length") throw new WritingError("llm.output_truncated");
        if (final.finishReason === "content_filter") throw new WritingError("llm.content_filtered");
        if (
          !chunks ||
          text !== result.content ||
          final.content !== text ||
          final.status !== "succeeded" ||
          final.finishReason !== "stop" ||
          result.attempts.length !== 1 ||
          result.usageEventIds.length !== 1 ||
          result.usageEventIds[0] !== final.usageEventId
        )
          throw new WritingError("llm.provider_protocol_error");
        return { text, chunks, callId: final.callId, usageId: final.usageEventId };
      } catch (error) {
        if (error instanceof LlmGatewayError && error.cause instanceof WritingError) throw error.cause;
        if (error instanceof LlmGatewayError) throw new WritingError(error.code);
        throw error;
      }
    }
  };
}
