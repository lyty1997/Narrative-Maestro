/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：定义 Agent 工具授权使用的共享类型、分层工具名与只读工具箱契约。
 */

import type { TaskKind } from "./api/common.ts";

export const AGENT_TYPES = Object.freeze([
  "director",
  "writer",
  "reviewer",
  "graphbuilder",
  "stylist"
] as const);
export type AgentType = (typeof AGENT_TYPES)[number];

export const PUBLIC_AGENT_TOOL_NAMES = Object.freeze([
  "llm.call",
  "llm.stream",
  "task.progress",
  "task.log",
  "content_safety.check",
  "context.request",
  "tool_result.record"
] as const);
export type PublicAgentToolName = (typeof PUBLIC_AGENT_TOOL_NAMES)[number];

export const AGENT_TOOL_NAMES = Object.freeze({
  director: Object.freeze([
    "workflow.transition",
    "agent.dispatch",
    "review.translate",
    "review.challenge",
    "user_decision.apply",
    "graph.merge_or_discard_pending"
  ] as const),
  writer: Object.freeze([
    "draft.start_stream",
    "draft.append_delta",
    "draft.pause",
    "draft.resume",
    "draft.rewrite_region",
    "draft.finish"
  ] as const),
  reviewer: Object.freeze([
    "review.create_report",
    "review.add_issue",
    "review.attach_evidence_ref",
    "review.attach_metric",
    "review.finalize_report"
  ] as const),
  graphbuilder: Object.freeze([
    "graph.extract_pending_patch",
    "graph.align_candidate",
    "graph.mark_requires_review",
    "graph.write_pending_patch"
  ] as const),
  stylist: Object.freeze([
    "style.load_config",
    "style.polish_text",
    "style.validate_polish",
    "style.rollback_to_original"
  ] as const)
} as const satisfies Readonly<Record<AgentType, readonly string[]>>);

type AgentToolNamesByType = (typeof AGENT_TOOL_NAMES)[AgentType];
export type AgentSpecificToolName = AgentToolNamesByType[number];
export type AgentVisibleToolName = PublicAgentToolName | AgentSpecificToolName;

export const ORCHESTRATOR_PRIVATE_TOOL_NAMES = Object.freeze([
  "raw_git.read_chapter_commit",
  "raw_eventstore.replay",
  "raw_graph.query_sql",
  "raw_graph.query_cypher",
  "raw_db.read_model",
  "token.estimate",
  "context.compress",
  "cache.read_write"
] as const);
export type OrchestratorPrivateToolName = (typeof ORCHESTRATOR_PRIVATE_TOOL_NAMES)[number];
export type ToolName = AgentVisibleToolName | OrchestratorPrivateToolName;

/**
 * #128 只定义静态可见性元数据；参数 schema、执行器与逐次 Runtime 校验由 #134 组合接入。
 * 因而这里不伪造尚未确认的参数字段，也不把本类型冒充 provider 专属 function schema。
 */
export interface ToolDefinition<TName extends ToolName = ToolName> {
  readonly name: TName;
  readonly description: string;
}

export interface AgentToolboxRequest {
  readonly agent: AgentType;
  readonly task_kind: TaskKind;
  readonly project_id: string;
  readonly task_id: string;
}

export interface AgentToolbox {
  readonly public_tools: readonly ToolDefinition<PublicAgentToolName>[];
  readonly agent_tools: readonly ToolDefinition<AgentSpecificToolName>[];
}
