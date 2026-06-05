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
