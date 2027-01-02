/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：仅在独立开发进程中使用本机网关和测试用量仓库，无真实密钥或付费回退。
 */

import { estimateLlmMessagesTokens } from "@narrative-maestro/core";
import { createLlmGateway, loadLlmConfigFromEnv, type LlmMessage } from "@narrative-maestro/llm";
import { createUuidV7 } from "@narrative-maestro/shared";
import { makeUsageTestStore, IDS } from "../llm/test-helpers.ts";

const model = "qwen4-35b-a3b";
const store = makeUsageTestStore();
const gateway = createLlmGateway({
  config: loadLlmConfigFromEnv({
    LLM_PROVIDER: "local",
    LOCAL_LLM_BASE_URL: "http://127.0.0.1:18081/v1",
    LLM_DEFAULT_MODEL: model,
    LOCAL_LLM_CONTEXT_TOKENS: "131072"
  }),
  metering: {
    withTenantTransaction: store.withTenantTransaction,
    pricing: { [model]: { inputPerToken: 0, outputPerToken: 0 } },
    providerCostMultiplier: () => 1,
    clock: { now: () => new Date() },
    currency: "CNY"
  }
});
type Task = "graphbuilder_extract" | "chapter_review" | "writer_chapter_draft";
export async function infer(taskKind: Task, messages: readonly LlmMessage[]) {
  const { maxOutputTokens } = gateway.planCall({ taskKind });
  const id = createUuidV7();
  const { content, finalAttempt } = await gateway.callStream(
    { tenantId: IDS.tenant, userId: IDS.user, projectId: IDS.project, chapterId: null },
    {
      taskId: id,
      taskKind,
      messages,
      inputTokensEstimate: estimateLlmMessagesTokens(messages),
      maxOutputTokens,
      traceId: createUuidV7()
    },
    { onEvent: () => undefined }
  );
  const row = store.events.at(-1);
  if (
    row?.taskId !== id ||
    row.id !== finalAttempt.usageEventId ||
    row.modelUsed !== model ||
    row.provider !== "local_openai" ||
    row.costMicrounits !== 0 ||
    finalAttempt.finishReason !== "stop"
  )
    throw new Error("本机调用证据缺失");
  console.error(
    JSON.stringify({
      taskKind,
      input: row.inputTokens + row.cacheHitTokens,
      output: row.outputTokens,
      cost: row.costMicrounits
    })
  );
  return content;
}
