/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：验证 ToolRegistry 的静态授权矩阵、跨 Agent/L3 隔离、确定性与运行时不可变性。
 */

import { describe, expect, expectTypeOf, it } from "vitest";

import { AgentToolboxNotAuthorizedError, STATIC_TOOL_REGISTRY } from "@narrative-maestro/core";
import type { AssembleRequest, ToolRegistry } from "@narrative-maestro/core";
import { AGENT_TYPES, FIXED_TASK_KINDS, ORCHESTRATOR_PRIVATE_TOOL_NAMES } from "@narrative-maestro/shared";
import type {
  AgentToolbox,
  AgentToolboxRequest,
  AgentType,
  PublicAgentToolName,
  TaskKind,
  ToolDefinition
} from "@narrative-maestro/shared";

const PROJECT_ID = "00000000-0000-7000-8000-000000000001";
const TASK_ID = "00000000-0000-7000-8000-000000000002";

const LEGAL_COMBINATIONS = [
  ["director", "director_planning"],
  ["director", "director_inspiration"],
  ["director", "director_side_query"],
  ["director", "director_translate"],
  ["director", "director_verify"],
  ["writer", "writer_chapter_draft"],
  ["writer", "writer_proposal"],
  ["reviewer", "chapter_review"],
  ["graphbuilder", "graphbuilder_extract"],
  ["graphbuilder", "import_analysis"],
  ["stylist", "extension_stylist"]
] as const satisfies readonly (readonly [AgentType, TaskKind])[];

function request(agent: AgentType, taskKind: TaskKind): AgentToolboxRequest {
  return {
    agent,
    task_kind: taskKind,
    project_id: PROJECT_ID,
    task_id: TASK_ID
  };
}

function toolboxNames(toolbox: Readonly<AgentToolbox>): {
  readonly public_tools: readonly string[];
  readonly agent_tools: readonly string[];
} {
  return {
    public_tools: toolbox.public_tools.map((definition) => definition.name),
    agent_tools: toolbox.agent_tools.map((definition) => definition.name)
  };
}

describe("STATIC_TOOL_REGISTRY（#128）", () => {
  it("公开类型复用 shared TaskKind/AgentType，并提供可注入的只读查询端口", () => {
    expectTypeOf<AgentType>().toEqualTypeOf<
      "director" | "writer" | "reviewer" | "graphbuilder" | "stylist"
    >();
    expectTypeOf<AgentToolboxRequest["task_kind"]>().toEqualTypeOf<TaskKind>();
    expectTypeOf<AssembleRequest["agent"]>().toEqualTypeOf<AgentType>();
    expectTypeOf<AgentToolbox["public_tools"]>().toEqualTypeOf<
      readonly ToolDefinition<PublicAgentToolName>[]
    >();

    const injectedRegistry: ToolRegistry = STATIC_TOOL_REGISTRY;
    expect(injectedRegistry.getToolbox(request("writer", "writer_chapter_draft"))).toBeDefined();
  });

  it("Director / Writer / Reviewer 代表性合法组合返回精确 L1/L2 golden", () => {
    expect({
      director: toolboxNames(STATIC_TOOL_REGISTRY.getToolbox(request("director", "director_translate"))),
      writer: toolboxNames(STATIC_TOOL_REGISTRY.getToolbox(request("writer", "writer_chapter_draft"))),
      reviewer: toolboxNames(STATIC_TOOL_REGISTRY.getToolbox(request("reviewer", "chapter_review")))
    }).toMatchInlineSnapshot(`
      {
        "director": {
          "agent_tools": [
            "workflow.transition",
            "agent.dispatch",
            "review.translate",
            "review.challenge",
            "user_decision.apply",
            "graph.merge_or_discard_pending",
          ],
          "public_tools": [
            "llm.call",
            "llm.stream",
            "task.progress",
            "task.log",
            "content_safety.check",
            "context.request",
            "tool_result.record",
          ],
        },
        "reviewer": {
          "agent_tools": [
            "review.create_report",
            "review.add_issue",
            "review.attach_evidence_ref",
            "review.attach_metric",
            "review.finalize_report",
          ],
          "public_tools": [
            "llm.call",
            "llm.stream",
            "task.progress",
            "task.log",
            "content_safety.check",
            "context.request",
            "tool_result.record",
          ],
        },
        "writer": {
          "agent_tools": [
            "draft.start_stream",
            "draft.append_delta",
            "draft.pause",
            "draft.resume",
            "draft.rewrite_region",
            "draft.finish",
          ],
          "public_tools": [
            "llm.call",
            "llm.stream",
            "task.progress",
            "task.log",
            "content_safety.check",
            "context.request",
            "tool_result.record",
          ],
        },
      }
    `);
  });

  it("Director 主线程与预留旁路线程只获得 L1 公共工具，不继承 Director L2 写能力", () => {
    for (const taskKind of ["director_inspiration", "director_planning", "director_side_query"] as const) {
      const toolbox = STATIC_TOOL_REGISTRY.getToolbox(request("director", taskKind));
      expect(toolbox.agent_tools).toEqual([]);
      expect(STATIC_TOOL_REGISTRY.getLlmToolList(request("director", taskKind))).toEqual(
        toolbox.public_tools
      );
      expect(JSON.stringify(toolbox)).not.toContain("workflow.transition");
      expect(JSON.stringify(toolbox)).not.toContain("user_decision.apply");
    }
  });

  it("GraphBuilder / Stylist 使用显式占位映射，既非空也不回退成全部 L2 工具", () => {
    expect(
      toolboxNames(STATIC_TOOL_REGISTRY.getToolbox(request("graphbuilder", "graphbuilder_extract")))
        .agent_tools
    ).toEqual([
      "graph.extract_pending_patch",
      "graph.align_candidate",
      "graph.mark_requires_review",
      "graph.write_pending_patch"
    ]);
    expect(
      toolboxNames(STATIC_TOOL_REGISTRY.getToolbox(request("graphbuilder", "import_analysis"))).agent_tools
    ).toEqual([
      "graph.extract_pending_patch",
      "graph.align_candidate",
      "graph.mark_requires_review",
      "graph.write_pending_patch"
    ]);
    expect(
      toolboxNames(STATIC_TOOL_REGISTRY.getToolbox(request("stylist", "extension_stylist"))).agent_tools
    ).toEqual([
      "style.load_config",
      "style.polish_text",
      "style.validate_polish",
      "style.rollback_to_original"
    ]);
  });

  it("候选 Writer 只有公共工具，不能直接写章或送审", () => {
    const args = request("writer", "writer_proposal");
    const toolbox = STATIC_TOOL_REGISTRY.getToolbox(args);
    expect(toolbox.agent_tools).toEqual([]);
    expect(STATIC_TOOL_REGISTRY.getLlmToolList(args)).toEqual(toolbox.public_tools);
  });

  it("跨 Agent L2 权限不可见", () => {
    const writerNames = new Set(
      STATIC_TOOL_REGISTRY.getLlmToolList(request("writer", "writer_chapter_draft")).map(
        (definition) => definition.name
      )
    );
    const directorNames = new Set(
      STATIC_TOOL_REGISTRY.getLlmToolList(request("director", "director_verify")).map(
        (definition) => definition.name
      )
    );

    expect(writerNames.has("workflow.transition")).toBe(false);
    expect(writerNames.has("review.finalize_report")).toBe(false);
    expect(directorNames.has("draft.finish")).toBe(false);
    expect(directorNames.has("graph.write_pending_patch")).toBe(false);
  });

  it("所有 L3/raw 工具对全部 Agent 均不可见，也不会进入 LLM tool list 序列化结果", () => {
    for (const [agent, taskKind] of LEGAL_COMBINATIONS) {
      const toolbox = STATIC_TOOL_REGISTRY.getToolbox(request(agent, taskKind));
      const llmToolList = STATIC_TOOL_REGISTRY.getLlmToolList(request(agent, taskKind));
      const toolboxJson = JSON.stringify(toolbox);
      const llmToolListJson = JSON.stringify(llmToolList);

      for (const privateToolName of ORCHESTRATOR_PRIVATE_TOOL_NAMES) {
        expect(toolboxJson).not.toContain(privateToolName);
        expect(llmToolListJson).not.toContain(privateToolName);
      }
      expect(llmToolList.every((definition) => !definition.name.startsWith("raw_"))).toBe(true);
    }
  });

  it("未列入白名单的 agent + task_kind 组合与未知 extension 均稳定 fail-loud", () => {
    const allTaskKinds = [...FIXED_TASK_KINDS, "extension_stylist", "extension_unregistered"] as const;
    const legalKeys = new Set(LEGAL_COMBINATIONS.map(([agent, taskKind]) => `${agent}:${taskKind}`));

    for (const agent of AGENT_TYPES) {
      for (const taskKind of allTaskKinds) {
        if (legalKeys.has(`${agent}:${taskKind}`)) continue;
        expect(() => STATIC_TOOL_REGISTRY.getToolbox(request(agent, taskKind))).toThrow(
          AgentToolboxNotAuthorizedError
        );
      }
    }

    // 模拟未经过 TypeScript 边界的 JS 调用方；Registry 自身仍须 deny-by-default。
    const runtimeRequest = request("writer", "writer_chapter_draft");
    expect(Reflect.set(runtimeRequest, "agent", "unknown")).toBe(true);
    expect(() => STATIC_TOOL_REGISTRY.getToolbox(runtimeRequest)).toThrow(
      "agent + task_kind 未获静态工具授权"
    );
  });

  it("相同授权输入确定、无重复且返回对象及定义都不可被调用方修改", () => {
    const firstRequest = request("director", "director_verify");
    const secondRequest: AgentToolboxRequest = {
      ...firstRequest,
      project_id: "00000000-0000-7000-8000-000000000099",
      task_id: "00000000-0000-7000-8000-000000000100"
    };
    const first = STATIC_TOOL_REGISTRY.getToolbox(firstRequest);
    const second = STATIC_TOOL_REGISTRY.getToolbox(secondRequest);
    const firstLlmList = STATIC_TOOL_REGISTRY.getLlmToolList(firstRequest);
    const secondLlmList = STATIC_TOOL_REGISTRY.getLlmToolList(secondRequest);
    const firstDefinition = first.public_tools[0];
    if (firstDefinition === undefined) throw new Error("测试前置失败：L1 工具箱不能为空");

    expect(first).toBe(second);
    expect(firstLlmList).toBe(secondLlmList);
    expect(JSON.stringify(first)).toBe(JSON.stringify(second));
    expect(JSON.stringify(firstLlmList)).toBe(JSON.stringify(secondLlmList));

    const names = firstLlmList.map((definition) => definition.name);
    expect(new Set(names).size).toBe(names.length);
    expect(Object.isFrozen(STATIC_TOOL_REGISTRY)).toBe(true);
    expect(Object.isFrozen(first)).toBe(true);
    expect(Object.isFrozen(first.public_tools)).toBe(true);
    expect(Object.isFrozen(first.agent_tools)).toBe(true);
    expect(Object.isFrozen(firstLlmList)).toBe(true);
    expect(firstLlmList.every((definition) => Object.isFrozen(definition))).toBe(true);

    expect(Reflect.set(first.public_tools, "0", first.agent_tools[0])).toBe(false);
    expect(Reflect.set(firstDefinition, "name", "raw_db.read_model")).toBe(false);
    expect(STATIC_TOOL_REGISTRY.getToolbox(firstRequest)).toBe(first);
    expect(first.public_tools[0]?.name).toBe("llm.call");
  });
});
