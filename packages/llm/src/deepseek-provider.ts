/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：实现 DeepSeek OpenAI-compatible 单 attempt 流式调用、SSE 校验与终态 usage 提取。
 */

import type { ModelId } from "./contract.ts";
import { DEFAULT_DEEPSEEK_CONTEXT_LIMITS } from "./deepseek-models.ts";
import { ChatCompletionsProvider } from "./chat-completions.ts";

export interface DeepSeekProviderConfig {
  readonly apiKey: string;
  readonly baseUrl?: string;
  readonly timeoutMs?: number;
  readonly contextLimits?: Readonly<Record<ModelId, number>>;
  readonly fetchImpl?: typeof fetch;
}

export class DeepSeekProvider extends ChatCompletionsProvider {
  constructor(config: Readonly<DeepSeekProviderConfig>) {
    if (config.apiKey.trim().length === 0) throw new Error("DeepSeek apiKey 不能为空");
    const timeoutMs = config.timeoutMs ?? 120_000;
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0) {
      throw new Error("DeepSeek timeoutMs 必须是正安全整数");
    }
    const baseUrl = new URL(config.baseUrl ?? "https://api.deepseek.com");
    if (baseUrl.protocol !== "https:" && baseUrl.protocol !== "http:") {
      throw new Error("DeepSeek baseUrl 只允许 http/https");
    }

    const apiKey = config.apiKey;
    const fetchImpl = config.fetchImpl ?? globalThis.fetch;
    const endpoint = new URL("chat/completions", `${baseUrl.toString().replace(/\/$/, "")}/`).toString();
    super({
      id: "deepseek",
      timeoutMs,
      contextLimits: config.contextLimits ?? DEFAULT_DEEPSEEK_CONTEXT_LIMITS,
      open(request, signal) {
        return fetchImpl(endpoint, {
          method: "POST",
          redirect: "error",
          headers: {
            authorization: `Bearer ${apiKey}`,
            "content-type": "application/json",
            accept: "text/event-stream"
          },
          body: JSON.stringify({
            model: request.model,
            messages: request.messages,
            max_tokens: request.maxOutputTokens,
            stream: true,
            stream_options: { include_usage: true }
          }),
          signal
        });
      }
    });
  }
}
