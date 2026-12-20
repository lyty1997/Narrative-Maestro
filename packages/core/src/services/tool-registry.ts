/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：实现 Agent 与 TaskKind 的静态工具白名单、L3 隔离和确定性只读查询端口。
 */

import {
  AGENT_TOOL_NAMES,
  ORCHESTRATOR_PRIVATE_TOOL_NAMES,
  PUBLIC_AGENT_TOOL_NAMES
} from "@narrative-maestro/shared";
import type {
  AgentSpecificToolName,
  AgentToolbox,
  AgentToolboxRequest,
  AgentType,
  AgentVisibleToolName,
  OrchestratorPrivateToolName,
  PublicAgentToolName,
  ToolDefinition
} from "@narrative-maestro/shared";

export type {
  AgentToolbox,
  AgentToolboxRequest,
  AgentType,
  AgentVisibleToolName,
  ToolDefinition
} from "@narrative-maestro/shared";

export interface ToolRegistry {
  getToolbox(request: Readonly<AgentToolboxRequest>): AgentToolbox;
  /** LLM 可见性的唯一列表来源；参数 schema 与执行接线属于 #134。 */
  getLlmToolList(request: Readonly<AgentToolboxRequest>): readonly ToolDefinition<AgentVisibleToolName>[];
}

/** 未列入编译期白名单的 agent + task_kind 组合统一以该稳定内部错误 fail-loud。 */
export class AgentToolboxNotAuthorizedError extends Error {
  constructor() {
    super("agent + task_kind 未获静态工具授权");
    this.name = "AgentToolboxNotAuthorizedError";
  }
}

function freezeDefinition<TName extends ToolDefinition["name"]>(
  name: TName,
  description: string
): ToolDefinition<TName> {
  return Object.freeze({ name, description });
}

const TOOL_DESCRIPTIONS = Object.freeze({
  "llm.call": "通过统一 LLM Gateway 执行非流式模型调用。",
  "llm.stream": "通过统一 LLM Gateway 执行流式模型调用。",
  "task.progress": "记录 Agent 任务生命周期进度。",
  "task.log": "记录不含密钥或正文全文的结构化任务日志。",
  "content_safety.check": "通过内容合规服务检查受控文本。",
  "context.request": "请求 Context Orchestrator 装配任务上下文。",
  "tool_result.record": "按 Layer B 规则登记工具结果摘要或指针。",
  "workflow.transition": "按状态机与确认门禁推进工作流。",
  "agent.dispatch": "调度获授权的下游 Agent 任务。",
  "review.translate": "把审核报告转译成用户可执行建议。",
  "review.challenge": "对审核结论发起受控反质询。",
  "user_decision.apply": "应用已显式确认的用户决策。",
  "graph.merge_or_discard_pending": "按用户决策合并或丢弃图谱 pending patch。",
  "draft.start_stream": "开始 DRAFT 正文流式生产。",
  "draft.append_delta": "向当前 DRAFT 流追加正文增量。",
  "draft.pause": "暂停当前 DRAFT 生产任务。",
  "draft.resume": "恢复获准继续的 DRAFT 生产任务。",
  "draft.rewrite_region": "改写 DRAFT 中的受控正文区域。",
  "draft.finish": "完成 DRAFT 生产并进入受控落盘流程。",
  "review.create_report": "创建当前章节的审核报告草稿。",
  "review.add_issue": "向审核报告追加结构化问题。",
  "review.attach_evidence_ref": "向审核问题附加证据指针。",
  "review.attach_metric": "向审核报告附加规则化指标。",
  "review.finalize_report": "完成并冻结审核报告。",
  "graph.extract_pending_patch": "从受控文本抽取图谱 pending patch。",
  "graph.align_candidate": "把抽取候选与正式图谱快照做规则化对齐。",
  "graph.mark_requires_review": "把不确定图谱候选标为需要用户复核。",
  "graph.write_pending_patch": "只写候选 pending patch，不写正式图谱。",
  "style.load_config": "读取当前项目的受控文风配置。",
  "style.polish_text": "仅在表达层润色 DRAFT 文本。",
  "style.validate_polish": "校验润色没有改变结构事实。",
  "style.rollback_to_original": "把失败的润色结果回退到原文。",
  "raw_git.read_chapter_commit": "按 git ref 读取章节原文。",
  "raw_eventstore.replay": "回放受控 EventStore 事件流。",
  "raw_graph.query_sql": "读取 AGE 图谱的一跳或属性快照。",
  "raw_graph.query_cypher": "读取 AGE 图谱的多跳关系快照。",
  "raw_db.read_model": "从业务表读取上下文装配所需模型。",
  "token.estimate": "估算 Context Orchestrator 的输入 token。",
  "context.compress": "执行 Layer A 或 Layer B 上下文压缩。",
  "cache.read_write": "读写 Context Orchestrator 的 Valkey 缓存。"
} as const satisfies Readonly<Record<ToolDefinition["name"], string>>);

function definitionsFor<const TNames extends readonly ToolDefinition["name"][]>(
  names: TNames
): readonly ToolDefinition<TNames[number]>[] {
  return Object.freeze(names.map((name) => freezeDefinition(name, TOOL_DESCRIPTIONS[name])));
}

const PUBLIC_TOOL_DEFINITIONS: readonly ToolDefinition<PublicAgentToolName>[] =
  definitionsFor(PUBLIC_AGENT_TOOL_NAMES);

const AGENT_TOOL_DEFINITIONS = Object.freeze({
  director: definitionsFor(AGENT_TOOL_NAMES.director),
  writer: definitionsFor(AGENT_TOOL_NAMES.writer),
  reviewer: definitionsFor(AGENT_TOOL_NAMES.reviewer),
  graphbuilder: definitionsFor(AGENT_TOOL_NAMES.graphbuilder),
  stylist: definitionsFor(AGENT_TOOL_NAMES.stylist)
} as const satisfies Readonly<Record<AgentType, readonly ToolDefinition<AgentSpecificToolName>[]>>);

// 仅供 Context Orchestrator 内部注册；不从 core 公共出口导出，也不参与任何 Agent toolbox 组合。
const ORCHESTRATOR_PRIVATE_TOOL_DEFINITIONS: readonly ToolDefinition<OrchestratorPrivateToolName>[] =
  definitionsFor(ORCHESTRATOR_PRIVATE_TOOL_NAMES);

function assertUniqueDefinitions(definitions: readonly ToolDefinition[]): void {
  const names = definitions.map((definition) => definition.name);
  if (new Set(names).size !== names.length) {
    throw new Error("静态工具注册表存在重复工具名");
  }
}

function assertPrivateToolsAreDisjoint(): void {
  const visibleNames = new Set<ToolDefinition["name"]>([
    ...PUBLIC_AGENT_TOOL_NAMES,
    ...AGENT_TOOL_NAMES.director,
    ...AGENT_TOOL_NAMES.writer,
    ...AGENT_TOOL_NAMES.reviewer,
    ...AGENT_TOOL_NAMES.graphbuilder,
    ...AGENT_TOOL_NAMES.stylist
  ]);
  if (ORCHESTRATOR_PRIVATE_TOOL_DEFINITIONS.some((definition) => visibleNames.has(definition.name))) {
    throw new Error("L3 私有工具与 Agent 可见工具注册表发生重叠");
  }
}

assertUniqueDefinitions(PUBLIC_TOOL_DEFINITIONS);
for (const definitions of Object.values(AGENT_TOOL_DEFINITIONS)) assertUniqueDefinitions(definitions);
assertUniqueDefinitions(ORCHESTRATOR_PRIVATE_TOOL_DEFINITIONS);
assertPrivateToolsAreDisjoint();

interface RegistryEntry {
  readonly toolbox: AgentToolbox;
  readonly llmToolList: readonly ToolDefinition<AgentVisibleToolName>[];
}

function createRegistryEntry(agent: AgentType): RegistryEntry {
  const agentTools: readonly ToolDefinition<AgentSpecificToolName>[] = AGENT_TOOL_DEFINITIONS[agent];
  const llmToolList = Object.freeze([...PUBLIC_TOOL_DEFINITIONS, ...agentTools]);
  assertUniqueDefinitions(llmToolList);
  return Object.freeze({
    toolbox: Object.freeze({
      public_tools: PUBLIC_TOOL_DEFINITIONS,
      agent_tools: agentTools
    }),
    llmToolList
  });
}

function createPublicOnlyRegistryEntry(): RegistryEntry {
  const llmToolList = Object.freeze([...PUBLIC_TOOL_DEFINITIONS]);
  return Object.freeze({
    toolbox: Object.freeze({
      public_tools: PUBLIC_TOOL_DEFINITIONS,
      agent_tools: Object.freeze([])
    }),
    llmToolList
  });
}

const TOOLBOX_BY_AGENT = Object.freeze({
  director: createRegistryEntry("director"),
  writer: createRegistryEntry("writer"),
  reviewer: createRegistryEntry("reviewer"),
  graphbuilder: createRegistryEntry("graphbuilder"),
  stylist: createRegistryEntry("stylist")
} as const satisfies Readonly<Record<AgentType, RegistryEntry>>);

const PUBLIC_ONLY_TOOLBOX = createPublicOnlyRegistryEntry();

interface StaticAuthorizedTaskByAgent {
  readonly director:
    | "director_planning"
    | "director_inspiration"
    | "director_side_query"
    | "director_translate"
    | "director_verify";
  readonly writer: "writer_chapter_draft" | "writer_proposal";
  readonly reviewer: "chapter_review";
  readonly graphbuilder: "graphbuilder_extract" | "import_analysis";
  readonly stylist: "extension_stylist";
}

type StaticAuthorizationKey = {
  [TAgent in AgentType]: `${TAgent}:${StaticAuthorizedTaskByAgent[TAgent]}`;
}[AgentType];

/**
 * Phase 1 最大权限集。`extension_${string}` 是 TaskKind 语法槽，不是通配授权；当前只列出 Stylist 实例。
 * GraphBuilder / Stylist 即使执行器尚未落地，也必须保留显式映射，不能以空分支回退到全量工具。
 */
const STATIC_AUTHORIZATION_TABLE = Object.freeze({
  "director:director_planning": PUBLIC_ONLY_TOOLBOX,
  "director:director_inspiration": PUBLIC_ONLY_TOOLBOX,
  "director:director_side_query": PUBLIC_ONLY_TOOLBOX,
  "director:director_translate": TOOLBOX_BY_AGENT.director,
  "director:director_verify": TOOLBOX_BY_AGENT.director,
  "writer:writer_chapter_draft": TOOLBOX_BY_AGENT.writer,
  "writer:writer_proposal": PUBLIC_ONLY_TOOLBOX,
  "reviewer:chapter_review": TOOLBOX_BY_AGENT.reviewer,
  "graphbuilder:graphbuilder_extract": TOOLBOX_BY_AGENT.graphbuilder,
  "graphbuilder:import_analysis": TOOLBOX_BY_AGENT.graphbuilder,
  "stylist:extension_stylist": TOOLBOX_BY_AGENT.stylist
} as const satisfies Readonly<Record<StaticAuthorizationKey, RegistryEntry>>);

function hasOwnKey<TValue extends object>(value: TValue, key: PropertyKey): key is keyof TValue {
  return Object.hasOwn(value, key);
}

function resolveEntry(request: Readonly<AgentToolboxRequest>): RegistryEntry {
  const key = `${request.agent}:${request.task_kind}`;
  if (!hasOwnKey(STATIC_AUTHORIZATION_TABLE, key)) {
    throw new AgentToolboxNotAuthorizedError();
  }
  return STATIC_AUTHORIZATION_TABLE[key];
}

/** 无状态、冻结的默认端口，可直接注入 Director 或后续 Agent Runtime。 */
export const STATIC_TOOL_REGISTRY: ToolRegistry = Object.freeze({
  getToolbox(request: Readonly<AgentToolboxRequest>): AgentToolbox {
    return resolveEntry(request).toolbox;
  },
  getLlmToolList(request: Readonly<AgentToolboxRequest>): readonly ToolDefinition<AgentVisibleToolName>[] {
    return resolveEntry(request).llmToolList;
  }
});
