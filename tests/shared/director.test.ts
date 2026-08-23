/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：验证 Director M1 同步请求、消息 envelope 与显式阶段推进共享 schema。
 */

import { describe, expect, it } from "vitest";

import {
  DirectorMessageCreateRequestSchema,
  DirectorMessageCreateResponseSchema,
  DirectorMessageResourceSchema,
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
});
