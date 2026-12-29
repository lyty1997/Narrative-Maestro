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
  /** 仅供本机计数替身显式声明。环境配置和普通传输均不能开启。 */
  readonly testReplay?: "loopback-429";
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
      // fetch 注入、回环地址和错误体单独均不是未执行证明。回放只认直接绑定的
      // 计数服务、固定占位密钥及显式约定，不扩大到云端、路径代理或 URL 别名。
      loopbackReplay:
        config.testReplay === "loopback-429" &&
        apiKey === "loopback-placeholder" &&
        config.baseUrl === baseUrl.origin &&
        /^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}$/u.test(baseUrl.origin),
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
