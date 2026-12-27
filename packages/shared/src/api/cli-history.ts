/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：分开校验外部助手获准的完整问答和网页带来源的主会话，旧消息协议保持原状。
 */

import { z } from "zod";
import { CliExecutorSchema } from "../cli.ts";
import { UuidSchema } from "./common.ts";
import { CliDirectorChatSchema, CliGrantSchema } from "./cli.ts";
import { DirectorUserMessageResourceSchema, DirectorAssistantMessageResourceSchema } from "./director.ts";
import { PostgresTextSchema } from "./postgres.ts";

const Sequence = z.int().positive().max(2147483647);
const Revision = z.int().min(0).max(2147483647);
const origin = {
  source: z.enum(["platform", "external_cli"]),
  executor: CliExecutorSchema.nullable()
};
function correctSource(m: { source: string; executor: string | null }) {
  return (m.source === "platform") === (m.executor === null);
}
export const PendingQuestionSchema = CliDirectorChatSchema.extend({ turn_id: UuidSchema });
export type PendingQuestion = z.infer<typeof PendingQuestionSchema>;
export const CliListedGrantSchema = CliGrantSchema.extend({
  period_kind: z.literal("creation").optional(),
  pending_turn: PendingQuestionSchema.optional()
}).refine((g) => !g.pending_turn || (g.director_chat === true && g.pending_turn.basis_id === g.basis_id));
export type CliListedGrant = z.infer<typeof CliListedGrantSchema>;

export const SourcedDirectorMessageSchema = z
  .discriminatedUnion("role", [
    DirectorUserMessageResourceSchema.safeExtend(origin),
    DirectorAssistantMessageResourceSchema.extend(origin)
  ])
  .refine(correctSource);
export type SourcedDirectorMessage = z.infer<typeof SourcedDirectorMessageSchema>;
export const SourcedDirectorHistorySchema = z
  .strictObject({
    conversation_revision: Revision,
    messages: z.array(SourcedDirectorMessageSchema).max(200)
  })
  .refine((page) => {
    const ids = new Set<string>();
    for (const [i, m] of page.messages.entries()) {
      if (
        m.sequence > page.conversation_revision ||
        ids.has(m.id) ||
        m.sequence >= (page.messages[i - 1]?.sequence ?? Infinity)
      )
        return false;
      ids.add(m.id);
      if (m.role === "director") {
        const q = page.messages[i + 1];
        if (
          q?.role !== "user" ||
          q.sequence + 1 !== m.sequence ||
          q.id !== m.reply_to_message_id ||
          q.task_id !== m.task_id ||
          m.source !== q.source ||
          m.executor !== q.executor
        )
          return false;
      } else if (m.source === "external_cli" && page.messages[i - 1]?.reply_to_message_id !== m.id)
        return false;
    }
    return true;
  });
const shared = { id: UuidSchema, sequence: Sequence, content: PostgresTextSchema, ...origin };
const Question = z.strictObject({ ...shared, role: z.literal("user"), reply_to_message_id: z.null() });
const Answer = z.strictObject({ ...shared, role: z.literal("director"), reply_to_message_id: UuidSchema });
const Message = z.discriminatedUnion("role", [Question, Answer]).refine(correctSource);
export const CliHistorySchema = z
  .strictObject({
    conversation_revision: Revision,
    pending_turn: PendingQuestionSchema.nullable(),
    messages: z.array(Message).max(200)
  })
  .refine((page) => {
    if (page.pending_turn && page.pending_turn.expected_revision !== page.conversation_revision) return false;
    const ids = new Set<string>();
    for (let i = 0; i < page.messages.length; i += 2) {
      const q = page.messages[i],
        a = page.messages[i + 1];
      if (
        !q ||
        !a ||
        q.role !== "user" ||
        a.role !== "director" ||
        q.id !== a.reply_to_message_id ||
        q.sequence + 1 !== a.sequence ||
        q.sequence <= (page.messages[i - 1]?.sequence ?? 0) ||
        a.sequence > page.conversation_revision ||
        q.source !== a.source ||
        q.executor !== a.executor ||
        q.id === a.id ||
        ids.has(q.id) ||
        ids.has(a.id)
      )
        return false;
      ids.add(q.id);
      ids.add(a.id);
    }
    return true;
  });
export type CliHistory = z.infer<typeof CliHistorySchema>;
