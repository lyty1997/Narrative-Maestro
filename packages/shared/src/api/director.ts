/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：定义 Director 主会话消息与显式阶段推进的共享 wire schema 和关联不变量。
 */

import { z } from "zod";

import { IsoDateSchema, UuidSchema } from "./common.ts";
import { PostgresTextSchema } from "./postgres.ts";

const MessageSequenceSchema = z.number().int().positive().max(2_147_483_647);

export const DirectorMessageCreateRequestSchema = z
  .object({
    client_message_id: UuidSchema,
    content: PostgresTextSchema.trim().min(1).max(4_000),
    response_mode: z.literal("sync")
  })
  .strict();
export type DirectorMessageCreateRequest = z.infer<typeof DirectorMessageCreateRequestSchema>;

export const DirectorUserMessageResourceSchema = z
  .object({
    id: UuidSchema,
    sequence: MessageSequenceSchema,
    role: z.literal("user"),
    content: z.string(),
    client_message_id: UuidSchema,
    task_id: UuidSchema,
    reply_to_message_id: z.null(),
    created_at: IsoDateSchema
  })
  .strict()
  .superRefine((message, ctx) => {
    if (message.client_message_id !== message.id) {
      ctx.addIssue({
        code: "custom",
        path: ["client_message_id"],
        message: "user client_message_id 必须等于消息 id"
      });
    }
  });

export const DirectorAssistantMessageResourceSchema = z
  .object({
    id: UuidSchema,
    sequence: MessageSequenceSchema,
    role: z.literal("director"),
    content: z.string(),
    client_message_id: z.null(),
    task_id: UuidSchema,
    reply_to_message_id: UuidSchema,
    created_at: IsoDateSchema
  })
  .strict();

export const DirectorMessageResourceSchema = z.discriminatedUnion("role", [
  DirectorUserMessageResourceSchema,
  DirectorAssistantMessageResourceSchema
]);
export type DirectorMessageResource = z.infer<typeof DirectorMessageResourceSchema>;

export const DirectorMessageCreateResponseSchema = z
  .object({
    mode: z.literal("sync"),
    user_message: DirectorUserMessageResourceSchema,
    assistant_message: DirectorAssistantMessageResourceSchema,
    task_id: UuidSchema
  })
  .strict()
  .superRefine((response, ctx) => {
    if (
      response.task_id !== response.user_message.task_id ||
      response.task_id !== response.assistant_message.task_id
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["task_id"],
        message: "顶层 task_id 必须与两条消息一致"
      });
    }
    if (response.assistant_message.reply_to_message_id !== response.user_message.id) {
      ctx.addIssue({
        code: "custom",
        path: ["assistant_message", "reply_to_message_id"],
        message: "Director 回复必须指向本次 user message"
      });
    }
  });
export type DirectorMessageCreateResponse = z.infer<typeof DirectorMessageCreateResponseSchema>;

export const StageAdvanceRequestSchema = z
  .object({
    from_status: z.literal("INSPIRATION"),
    to_status: z.literal("OUTLINE"),
    user_decision_id: UuidSchema
  })
  .strict();
export type StageAdvanceRequest = z.infer<typeof StageAdvanceRequestSchema>;
