/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：验证 Director M1 同步请求、消息 envelope 与显式阶段推进共享 schema。
 */

import { describe, expect, it } from "vitest";

import {
  WritingResourceSchema,
  DirectorMessageCreateRequestSchema,
  DirectorMessageCreateResponseSchema,
  DirectorMessageResourceSchema,
  DirectorSideMessageCreateRequestSchema,
  DirectorSideMessageCreateResponseSchema,
  DirectorSideThreadCreateRequestSchema,
  DirectorSideThreadResourceSchema,
  StageAdvanceRequestSchema
} from "@narrative-maestro/shared";

const IDS = {
  userMessage: "00000000-0000-7000-8000-000000000001",
  directorMessage: "00000000-0000-7000-8000-000000000002",
  task: "00000000-0000-7000-8000-000000000003",
  decision: "00000000-0000-7000-8000-000000000004"
} as const;

function responseFixture() {
  return {
    mode: "sync",
    user_message: {
      id: IDS.userMessage,
      sequence: 1,
      role: "user",
      content: "我想写一个被流放的皇子。",
      client_message_id: IDS.userMessage,
      task_id: IDS.task,
      reply_to_message_id: null,
      created_at: "2026-08-23T00:00:00.000Z"
    },
    assistant_message: {
      id: IDS.directorMessage,
      sequence: 2,
      role: "director",
      content: "他最想夺回的是权力、尊严，还是某个人？",
      client_message_id: null,
      task_id: IDS.task,
      reply_to_message_id: IDS.userMessage,
      created_at: "2026-08-23T00:00:01.000Z"
    },
    task_id: IDS.task
  } as const;
}

describe("Director wire schemas", () => {
  it("写作查回结果按用途限制字段，拒绝给过期稿应用权、错误章和未核实的文本", () => {
    const workspace = {
      kind: "chapter",
      action: "auto",
      chapter_id: IDS.task,
      chapter_revision: 2,
      base_git_ref: null,
      draft_revision: 3,
      scope: "book"
    };
    const base = {
      writing_id: IDS.decision,
      chapter_id: IDS.task,
      action: "draft",
      basis: {
        workspace,
        stage: "OUTLINE",
        current_version_id: null,
        has_draft: true,
        story_order_revision: 1,
        plan: null,
        outlines: [],
        previous: [],
        report_id: null
      }
    };
    const ready = { ...base, status: "ready", usage_mode: "apply", text: "保留尾空格  \r\n" };
    const pending = { ...base, status: "outcome_unknown", usage_mode: "none" };
    expect(WritingResourceSchema.parse(ready)).toEqual(ready);
    expect(WritingResourceSchema.parse(pending)).toEqual(pending);
    expect(WritingResourceSchema.safeParse({ ...ready, text: "🔑".repeat(500000) }).success).toBe(true);
    for (const rejected of [
      { ...pending, text: "残缺" },
      { ...pending, chapter_plan: "提前展示" },
      { ...pending, status: "failed" },
      { ...pending, status: "failed", error_code: "未审核的原始错误正文" },
      { ...pending, status: "failed", error_code: "rule.not_found" },
      { ...ready, text: " " },
      { ...ready, text: "🔑".repeat(500001) },
      { ...ready, writer_task_id: IDS.task },
      { ...ready, usage_mode: "compare" },
      { ...ready, status: "superseded" },
      { ...ready, chapter_id: IDS.userMessage },
      { ...ready, basis: { ...base.basis, workspace: { ...workspace, action: "discuss" } } }
    ])
      expect(WritingResourceSchema.safeParse(rejected).success).toBe(false);
  });

  it("请求只接受严格 sync 联合，拒绝 stream、空正文和额外字段", () => {
    const valid = {
      client_message_id: IDS.userMessage,
      content: "  一个复仇故事  ",
      response_mode: "sync"
    };
    expect(DirectorMessageCreateRequestSchema.parse(valid).content).toBe("一个复仇故事");
    expect(DirectorMessageCreateRequestSchema.safeParse({ ...valid, response_mode: "stream" }).success).toBe(
      false
    );
    expect(DirectorMessageCreateRequestSchema.safeParse({ ...valid, content: " \n " }).success).toBe(false);
    expect(DirectorMessageCreateRequestSchema.safeParse({ ...valid, stream_url: "/sse" }).success).toBe(
      false
    );
  });

  it("章节委托只允许本轮目标与匹配范围，旧请求与旁路不扩权", () => {
    const workspace = {
      kind: "chapter",
      action: "auto",
      chapter_id: IDS.decision,
      chapter_revision: 2,
      base_git_ref: null,
      draft_revision: 3
    };
    const input = { client_message_id: IDS.userMessage, content: "帮我起草本章", response_mode: "sync" };
    expect(DirectorMessageCreateRequestSchema.parse(input)).toEqual(input);
    const valid = { ...input, workspace };
    expect(DirectorMessageCreateRequestSchema.parse(valid).workspace).toMatchObject({
      ...workspace,
      scope: "book"
    });
    const selection = { start: 0, end: 2 };
    const picked = { ...workspace, scope: "selection", selection };
    expect(DirectorMessageCreateRequestSchema.parse({ ...input, workspace: picked }).workspace).toEqual(
      picked
    );
    expect(DirectorSideMessageCreateRequestSchema.safeParse(valid).success).toBe(false);
    for (const invalid of [
      { selection },
      { scope: "selection" },
      { scope: "chapter", selection },
      { ...picked, selection: { start: 1, end: 1 } },
      { ...picked, selection: { start: -1, end: 1 } },
      { action: "publish" },
      { ...picked, writer_task_id: IDS.task },
      { writing_id: IDS.task },
      { chapter_id: null },
      { draft_revision: 0 },
      { base_git_ref: "no" }
    ]) {
      expect(
        DirectorMessageCreateRequestSchema.safeParse({ ...input, workspace: { ...workspace, ...invalid } })
          .success
      ).toBe(false);
    }
    const pair = responseFixture();
    const withProposal = {
      ...pair,
      assistant_message: {
        ...pair.assistant_message,
        proposal: { kind: "writing", writing_id: IDS.decision }
      }
    };
    expect(DirectorMessageCreateResponseSchema.safeParse(withProposal).success).toBe(false);
    expect(
      DirectorMessageCreateResponseSchema.safeParse({
        ...withProposal,
        user_message: { ...pair.user_message, workspace: { ...workspace, action: "discuss" } }
      }).success
    ).toBe(false);
    expect(
      DirectorMessageCreateResponseSchema.safeParse({
        ...withProposal,
        user_message: { ...pair.user_message, workspace }
      }).success
    ).toBe(true);
  });
  it("按 role 强制 client/reply 字段，并校验成功消息对共享 task 且精确 reply", () => {
    const valid = responseFixture();
    expect(DirectorMessageCreateResponseSchema.parse(valid)).toEqual(valid);
    expect(
      DirectorMessageResourceSchema.safeParse({
        ...valid.user_message,
        client_message_id: IDS.directorMessage
      }).success
    ).toBe(false);
    expect(
      DirectorMessageResourceSchema.safeParse({ ...valid.assistant_message, reply_to_message_id: null })
        .success
    ).toBe(false);
    expect(
      DirectorMessageCreateResponseSchema.safeParse({
        ...valid,
        assistant_message: { ...valid.assistant_message, task_id: IDS.decision }
      }).success
    ).toBe(false);
    expect(
      DirectorMessageCreateResponseSchema.safeParse({
        ...valid,
        assistant_message: { ...valid.assistant_message, reply_to_message_id: IDS.decision }
      }).success
    ).toBe(false);
  });

  it("阶段推进仅接受 INSPIRATION → OUTLINE 且 user_decision_id 必填", () => {
    const valid = {
      from_status: "INSPIRATION",
      to_status: "OUTLINE",
      user_decision_id: IDS.decision
    };
    expect(StageAdvanceRequestSchema.parse(valid)).toEqual(valid);
    expect(StageAdvanceRequestSchema.safeParse({ ...valid, to_status: "RULES" }).success).toBe(false);
    expect(StageAdvanceRequestSchema.safeParse({ ...valid, user_decision_id: undefined }).success).toBe(
      false
    );
  });

  it("旁路创建/消息请求严格限制公开字段并固定 sync", () => {
    expect(DirectorSideThreadCreateRequestSchema.parse({ anchor_message_id: IDS.userMessage })).toEqual({
      anchor_message_id: IDS.userMessage
    });
    expect(
      DirectorSideThreadCreateRequestSchema.safeParse({
        anchor_message_id: IDS.userMessage,
        conversation_id: IDS.task
      }).success
    ).toBe(false);
    const message = {
      client_message_id: IDS.userMessage,
      content: "  解释这个目标  ",
      response_mode: "sync"
    } as const;
    expect(DirectorSideMessageCreateRequestSchema.parse(message).content).toBe("解释这个目标");
    expect(
      DirectorSideMessageCreateRequestSchema.safeParse({ ...message, response_mode: "stream" }).success
    ).toBe(false);
  });

  it("旁路资源强制运行态、完整 pair、revision、ID 隔离与正生命周期", () => {
    const pair = responseFixture();
    const resource = {
      id: IDS.decision,
      project_id: IDS.task,
      anchor: { message_id: IDS.directorMessage, sequence: 2 },
      revision: 1,
      status: "open",
      messages: [pair.user_message, pair.assistant_message],
      active_turn: null,
      created_at: "2026-08-23T00:00:00.000Z",
      expires_at: "2026-08-23T00:30:00.000Z"
    } as const;
    expect(DirectorSideThreadResourceSchema.parse(resource)).toEqual(resource);
    expect(
      DirectorSideThreadResourceSchema.parse({
        ...resource,
        status: "running",
        active_turn: {
          client_message_id: IDS.decision,
          content: "正在处理的问题",
          task_id: IDS.task,
          attempt_no: 1,
          started_at: "2026-08-23T00:01:00.000Z"
        }
      }).status
    ).toBe("running");
    expect(
      DirectorSideThreadResourceSchema.safeParse({
        ...resource,
        status: "running",
        active_turn: {
          client_message_id: IDS.directorMessage,
          content: "复用已成功的 Director message ID",
          task_id: IDS.task,
          attempt_no: 1,
          started_at: "2026-08-23T00:01:00.000Z"
        }
      }).success
    ).toBe(false);
    expect(
      DirectorSideThreadResourceSchema.safeParse({
        ...resource,
        created_at: "2026-08-23T08:00:00.000+08:00"
      }).success
    ).toBe(true);
    expect(
      DirectorSideThreadResourceSchema.safeParse({ ...resource, expires_at: resource.created_at }).success
    ).toBe(false);
    expect(
      DirectorSideThreadResourceSchema.safeParse({
        ...resource,
        expires_at: "2026-08-22T23:59:59.999Z"
      }).success
    ).toBe(false);
    expect(DirectorSideThreadResourceSchema.safeParse({ ...resource, status: "running" }).success).toBe(
      false
    );
    expect(
      DirectorSideThreadResourceSchema.safeParse({
        ...resource,
        active_turn: {
          client_message_id: IDS.decision,
          content: "正在处理的问题",
          task_id: IDS.task,
          attempt_no: 1,
          started_at: "2026-08-23T00:01:00.000Z"
        }
      }).success
    ).toBe(false);
    expect(DirectorSideThreadResourceSchema.safeParse({ ...resource, revision: 0 }).success).toBe(false);
    expect(
      DirectorSideThreadResourceSchema.safeParse({
        ...resource,
        messages: [pair.assistant_message, pair.user_message]
      }).success
    ).toBe(false);
    const response = {
      mode: "sync",
      side_thread_id: IDS.decision,
      side_thread_revision: 1,
      user_message: pair.user_message,
      assistant_message: pair.assistant_message,
      task_id: IDS.task
    } as const;
    expect(DirectorSideMessageCreateResponseSchema.parse(response)).toBeDefined();
    expect(
      DirectorSideMessageCreateResponseSchema.safeParse({ ...response, side_thread_revision: 2 }).success
    ).toBe(false);
  });
});
