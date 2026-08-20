/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：定义跨 Context Orchestrator 与 LLM Gateway 共享的传输无关消息契约。
 */

/**
 * LLM 可见消息的最小公共契约。
 *
 * 它不属于 HTTP/SSE wire，也不携 provider 专属字段。Context Orchestrator 负责按确定性顺序产出，
 * LLM Gateway 与 provider adapter 只能原样消费，禁止在调用边界二次拼接 prompt。
 */
export type LlmMessageRole = "system" | "user" | "assistant" | "tool";

export interface LlmMessage {
  readonly role: LlmMessageRole;
  readonly content: string;
}
