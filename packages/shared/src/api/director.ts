/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：定义 Director 主会话消息与显式阶段推进的共享 wire schema 和关联不变量。
 */

import { z } from "zod";

import { IsoDateSchema, UuidSchema } from "./common.ts";
import { WriterStreamErrorCodeSchema } from "./llm-stream.ts";
import { GitRefSchema } from "./chapters.ts";
import { PostgresTextSchema } from "./postgres.ts";

/** 仅 Director 消息的持久失败重放返回该证明；错误 payload 仍保持首次快照。 */
export const DIRECTOR_FINAL_REPLAY_HEADER = "X-Director-Idempotency-Status";
export const DIRECTOR_FINAL_REPLAY_VALUE = "failed_final";

const MessageSequenceSchema = z.number().int().positive().max(2_147_483_647);

export const ChapterWorkspaceSchema = z
  .strictObject({
    kind: z.literal("chapter"),
    chapter_id: UuidSchema,
    chapter_revision: MessageSequenceSchema,
    base_git_ref: GitRefSchema.nullable(),
    draft_revision: MessageSequenceSchema,
    action: z.enum(["auto", "discuss", "draft", "continue", "rewrite"]),
    scope: z.enum(["book", "chapter", "selection"]).default("book"),
    selection: z
      .strictObject({ start: z.number().int().min(0), end: z.number().int().positive().max(500_000) })
      .refine((s) => s.start < s.end)
      .optional()
  })
  .refine((w) => (w.scope === "selection") === (w.selection !== undefined), { path: ["selection"] });
export type ChapterWorkspace = z.infer<typeof ChapterWorkspaceSchema>;
export const WritingProposalSchema = z.strictObject({ kind: z.literal("writing"), writing_id: UuidSchema });

const writingIdentity = {
  writing_id: UuidSchema,
  chapter_id: UuidSchema,
  action: z.enum(["draft", "continue", "rewrite"]),
  basis: z.strictObject({
    workspace: ChapterWorkspaceSchema,
    stage: z.enum(["INSPIRATION", "OUTLINE"]),
    current_version_id: UuidSchema.nullable(),
    has_draft: z.boolean(),
    story_order_revision: MessageSequenceSchema.nullable(),
    plan: z
      .strictObject({ rule_id: UuidSchema, revision: MessageSequenceSchema, link_id: UuidSchema })
      .nullable(),
    outlines: z.array(z.strictObject({ id: UuidSchema, revision: MessageSequenceSchema })),
    previous: z
      .array(
        z.strictObject({
          chapter_id: UuidSchema,
          version_id: UuidSchema,
          git_ref: GitRefSchema,
          decision_id: UuidSchema
        })
      )
      .max(3),
    report_id: UuidSchema.nullable()
  })
};
const direction = PostgresTextSchema.min(1).max(4000);
const writingContent = {
  text: PostgresTextSchema.min(1)
    .max(1_000_000)
    .refine((t) => t.trim().length > 0 && Array.from(t).length <= 500_000),
  outline: direction.optional(),
  chapter_plan: direction.optional()
};
// 仅正式生成会因作者另行确认安排而暂停，候选稿不执行正式送审。
export const WritingFailureCodeSchema = WriterStreamErrorCodeSchema.exclude(["rule.not_found"]);
export type WritingFailureCode = z.infer<typeof WritingFailureCodeSchema>;
export const WritingResourceSchema = z
  .union([
    z.strictObject({
      ...writingIdentity,
      status: z.enum(["queued", "running", "outcome_unknown", "superseded"]),
      usage_mode: z.literal("none")
    }),
    z.strictObject({
      ...writingIdentity,
      status: z.literal("failed"),
      usage_mode: z.literal("none"),
      error_code: WritingFailureCodeSchema
    }),
    z.strictObject({
      ...writingIdentity,
      status: z.literal("ready"),
      usage_mode: z.literal("apply"),
      ...writingContent
    }),
    z.strictObject({
      ...writingIdentity,
      status: z.literal("superseded"),
      usage_mode: z.literal("compare"),
      ...writingContent
    })
  ])
  .refine(
    (r) =>
      r.chapter_id.toLowerCase() === r.basis.workspace.chapter_id.toLowerCase() &&
      (r.basis.workspace.action === "auto" || r.basis.workspace.action === r.action)
  );
export type WritingResource = z.infer<typeof WritingResourceSchema>;

export const DirectorMessageCreateRequestSchema = z
  .object({
    client_message_id: UuidSchema,
    content: PostgresTextSchema.trim().min(1).max(4_000),
    response_mode: z.literal("sync"),
    workspace: ChapterWorkspaceSchema.optional()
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
    workspace: ChapterWorkspaceSchema.optional(),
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
    proposal: WritingProposalSchema.optional(),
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
    const workspace = response.user_message.workspace;
    if (response.assistant_message.proposal && (!workspace || workspace.action === "discuss")) {
      ctx.addIssue({
        code: "custom",
        path: ["assistant_message", "proposal"],
        message: "只有作者本轮委托才能安排写作"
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

const SideMessageSequenceSchema = z.number().int().positive().max(16);
const SideThreadRevisionSchema = z.number().int().nonnegative().max(8);

export const DirectorSideThreadCreateRequestSchema = z
  .object({
    anchor_message_id: UuidSchema
  })
  .strict();
export type DirectorSideThreadCreateRequest = z.infer<typeof DirectorSideThreadCreateRequestSchema>;

export const DirectorSideMessageCreateRequestSchema = z
  .object({
    client_message_id: UuidSchema,
    content: PostgresTextSchema.trim().min(1).max(4_000),
    response_mode: z.literal("sync")
  })
  .strict();
export type DirectorSideMessageCreateRequest = z.infer<typeof DirectorSideMessageCreateRequestSchema>;

export const DirectorSideUserMessageResourceSchema = z
  .object({
    id: UuidSchema,
    sequence: SideMessageSequenceSchema,
    role: z.literal("user"),
    content: z.string(),
    client_message_id: UuidSchema,
    task_id: UuidSchema,
    reply_to_message_id: z.null(),
    created_at: IsoDateSchema
  })
  .strict()
  .superRefine((message, ctx) => {
    if (message.id !== message.client_message_id) {
      ctx.addIssue({
        code: "custom",
        path: ["client_message_id"],
        message: "旁路 user message id 必须等于 client_message_id"
      });
    }
  });

export const DirectorSideAssistantMessageResourceSchema = z
  .object({
    id: UuidSchema,
    sequence: SideMessageSequenceSchema,
    role: z.literal("director"),
    content: z.string(),
    client_message_id: z.null(),
    task_id: UuidSchema,
    reply_to_message_id: UuidSchema,
    created_at: IsoDateSchema
  })
  .strict();

export const DirectorSideMessageResourceSchema = z.discriminatedUnion("role", [
  DirectorSideUserMessageResourceSchema,
  DirectorSideAssistantMessageResourceSchema
]);
export type DirectorSideMessageResource = z.infer<typeof DirectorSideMessageResourceSchema>;

export const DirectorSideActiveTurnResourceSchema = z
  .object({
    client_message_id: UuidSchema,
    content: z.string(),
    task_id: UuidSchema,
    attempt_no: z.number().int().min(1).max(3),
    started_at: IsoDateSchema
  })
  .strict();
export type DirectorSideActiveTurnResource = z.infer<typeof DirectorSideActiveTurnResourceSchema>;

export const DirectorSideThreadResourceSchema = z
  .object({
    id: UuidSchema,
    project_id: UuidSchema,
    anchor: z
      .object({
        message_id: UuidSchema,
        sequence: MessageSequenceSchema
      })
      .strict(),
    revision: SideThreadRevisionSchema,
    status: z.enum(["open", "running"]),
    messages: z.array(DirectorSideMessageResourceSchema).max(16),
    active_turn: DirectorSideActiveTurnResourceSchema.nullable(),
    created_at: IsoDateSchema,
    expires_at: IsoDateSchema
  })
  .strict()
  .superRefine((thread, ctx) => {
    if ((thread.active_turn === null) !== (thread.status === "open")) {
      ctx.addIssue({
        code: "custom",
        path: ["status"],
        message: "旁路线程 status 必须在且仅在 active_turn 存在时为 running"
      });
    }
    const activeClientMessageId = thread.active_turn?.client_message_id;
    if (
      activeClientMessageId !== undefined &&
      thread.messages.some((message) => message.id === activeClientMessageId)
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["active_turn", "client_message_id"],
        message: "旁路 active turn 的 client_message_id 不得与已成功消息重复"
      });
    }
    if (!(Date.parse(thread.expires_at) > Date.parse(thread.created_at))) {
      ctx.addIssue({
        code: "custom",
        path: ["expires_at"],
        message: "旁路线程 expires_at 必须晚于 created_at"
      });
    }
    if (thread.messages.length !== thread.revision * 2) {
      ctx.addIssue({
        code: "custom",
        path: ["messages"],
        message: "旁路消息数必须等于 revision * 2"
      });
      return;
    }
    for (let index = 0; index < thread.messages.length; index += 2) {
      const user = thread.messages[index];
      const director = thread.messages[index + 1];
      const expectedUserSequence = index + 1;
      if (
        user?.role !== "user" ||
        user.sequence !== expectedUserSequence ||
        director?.role !== "director" ||
        director.sequence !== expectedUserSequence + 1 ||
        director.task_id !== user.task_id ||
        director.reply_to_message_id !== user.id
      ) {
        ctx.addIssue({
          code: "custom",
          path: ["messages", index],
          message: "旁路消息必须按连续 sequence 形成精确 user/director pair"
        });
      }
    }
  });
export type DirectorSideThreadResource = z.infer<typeof DirectorSideThreadResourceSchema>;

export const DirectorSideMessageCreateResponseSchema = z
  .object({
    mode: z.literal("sync"),
    side_thread_id: UuidSchema,
    side_thread_revision: SideThreadRevisionSchema,
    user_message: DirectorSideUserMessageResourceSchema,
    assistant_message: DirectorSideAssistantMessageResourceSchema,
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
        message: "旁路响应 task_id 必须与消息 task_id 一致"
      });
    }
    if (response.assistant_message.reply_to_message_id !== response.user_message.id) {
      ctx.addIssue({
        code: "custom",
        path: ["assistant_message", "reply_to_message_id"],
        message: "旁路 Director 回复必须指向本次 user message"
      });
    }
    if (
      response.assistant_message.sequence !== response.user_message.sequence + 1 ||
      response.assistant_message.sequence !== response.side_thread_revision * 2
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["side_thread_revision"],
        message: "旁路响应 sequence 必须对应发布后的 side_thread_revision"
      });
    }
  });
export type DirectorSideMessageCreateResponse = z.infer<typeof DirectorSideMessageCreateResponseSchema>;
