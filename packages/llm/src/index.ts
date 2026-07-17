/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：汇总并导出 LLM 包对外公开的调用与计量能力。
 */

/**
 * @narrative-maestro/llm 公共出口。
 *
 * A.04：LLM 调用计量契约 + 唯一业务入口 meteredLlmCall + 成本公式 + Mock provider。
 * 路由 / 重试 / 五层兜底 / SSE 流式属后续任务（A.12+），不在此包。
 */
export * from "./contract.ts";
export * from "./cost.ts";
export * from "./metered-call.ts";
export * from "./mock-provider.ts";
