/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：校验网页的单书授权以及本机工具能查到的授权清单，不返回签发凭据。
 */

import { z } from "zod";
import {
  CliAllowSchema,
  CliExecutorSchema,
  CliGrantStateSchema,
  CliKindSchema,
  type CliMaterial,
  CliMaterialSchema,
  CliMaterialsSchema,
  CliPairCodeSchema
} from "../cli.ts";
import { IsoDateSchema, UuidSchema } from "./common.ts";
import { DirectorMessageCreateRequestSchema } from "./director.ts";
import { PostgresTextSchema } from "./postgres.ts";

const Question = PostgresTextSchema.refine(
  (text) => text.trim().length > 0 && Array.from(text).length <= 4000
);
const HistoryIds = z
  .array(UuidSchema.toLowerCase())
  .refine((ids) => ids.length % 2 === 0 && new Set(ids).size === ids.length);
// 自定义截止按数据库实际签发时刻判断，浏览器时钟不参与授权裁决。
const GrantInstant = IsoDateSchema.refine((value) => {
  // 时区偏移可能把四位年份推到公元 0 年或五位年份，无法经 PG 和响应 schema 往返。
  const year = new Date(value).getUTCFullYear();
  return year >= 1 && year <= 9999;
});
export const CliGrantPeriodSchema = z.union([
  z.strictObject({ hours: z.literal([2, 8, 24]) }),
  z.strictObject({ until: GrantInstant })
]);
export type CliGrantPeriod = z.infer<typeof CliGrantPeriodSchema>;
export const CliGrantExtendSchema = z
  .strictObject({ expected_expires_at: GrantInstant, expires_at: GrantInstant })
  .refine((v) => Date.parse(v.expires_at) > Date.parse(v.expected_expires_at));

export const CliGrantRequestSchema = z
  .strictObject({
    period: CliGrantPeriodSchema.optional(),
    pair_code: CliPairCodeSchema,
    session_id: z.uuidv7().toLowerCase().optional(),
    expected_grant_id: UuidSchema.toLowerCase().nullable().optional(),
    director_chat: z.boolean().optional(),
    history_message_ids: HistoryIds.optional(),
    question: Question,
    materials: CliMaterialsSchema,
    allow: CliAllowSchema,
    chapter_id: UuidSchema.toLowerCase().optional()
  })
  .refine((input) => {
    if (input.period && !input.session_id) return false;
    if (!input.chapter_id && input.allow.some((kind) => kind !== "discussion")) return false;
    return (
      !input.allow.includes("review_note") ||
      input.materials.some((m) => (m.kind === "draft" || m.kind === "chapter") && m.id === input.chapter_id)
    );
  });
export type CliGrantRequest = z.infer<typeof CliGrantRequestSchema>;
export const CliGrantSchema = z.strictObject({
  scope: z.literal("project"),
  director_chat: z.literal(true).optional(),
  history_message_ids: HistoryIds.optional(),
  grant_id: UuidSchema,
  project_id: UuidSchema,
  title: z.string(),
  chapter_id: UuidSchema.nullable(),
  materials: CliMaterialsSchema,
  allow: CliAllowSchema,
  state: CliGrantStateSchema,
  created_at: IsoDateSchema,
  expires_at: IsoDateSchema,
  basis_id: UuidSchema
});
export type CliGrant = z.infer<typeof CliGrantSchema>;
const Revision = z.int().min(0).max(2147483647);
export const CliStatusSchema = CliGrantSchema.extend({
  state: z.literal("active"),
  conversation_revision: Revision.optional(),
  pending_turn_id: UuidSchema.nullable().optional()
}).refine((s) =>
  s.director_chat
    ? s.conversation_revision !== undefined && s.pending_turn_id !== undefined
    : s.conversation_revision === undefined && s.pending_turn_id === undefined
);
export type CliStatus = z.infer<typeof CliStatusSchema>;
export const CliCatalogRequestSchema = z.strictObject({
  pair_code: CliPairCodeSchema,
  session_id: z.uuidv7().toLowerCase().optional(),
  project_ids: z
    .array(UuidSchema.toLowerCase())
    .nonempty()
    .transform((ids) => [...new Set(ids)].sort())
});
export type CliCatalogRequest = z.infer<typeof CliCatalogRequestSchema>;
export const CliCatalogGrantSchema = z.strictObject({
  grant_id: UuidSchema,
  project_ids: z.array(UuidSchema).nonempty(),
  state: CliGrantStateSchema,
  created_at: IsoDateSchema,
  expires_at: IsoDateSchema
});
export type CliCatalogGrant = z.infer<typeof CliCatalogGrantSchema>;
// 命令行查状态不能得知未查询的书名、作品总数或作者身份。
export const CliAccessSchema = z.discriminatedUnion("scope", [
  CliStatusSchema,
  z.strictObject({ scope: z.literal("catalog"), expires_at: IsoDateSchema })
]);
export type CliAccess = z.infer<typeof CliAccessSchema>;
export const CliProjectSchema = z.strictObject({
  project_id: UuidSchema,
  title: PostgresTextSchema,
  updated_at: IsoDateSchema
});
export type CliProject = z.infer<typeof CliProjectSchema>;
export const CliProjectSearchSchema = PostgresTextSchema.refine((q) => q.trim().length > 0);
export const CliRevokeRequestSchema = z.strictObject({});

export const CLI_TEXT_LIMIT = 500_000;
const Source = CliMaterialSchema.extend({ text: PostgresTextSchema });
const Original = z.discriminatedUnion("kind", [
  Source.extend({ kind: z.literal("draft") }),
  Source.extend({ kind: z.literal("chapter") }),
  Source.extend({ kind: z.literal("outline"), title: PostgresTextSchema }),
  Source.extend({
    kind: z.literal("rule"),
    author_note: PostgresTextSchema.optional(),
    ending: PostgresTextSchema.optional(),
    ending_hook: PostgresTextSchema.optional(),
    perspective: PostgresTextSchema.optional(),
    pov: PostgresTextSchema.optional(),
    tone: PostgresTextSchema.optional()
  })
]);
export type CliOriginal = z.infer<typeof Original>;

// 作者预览与助手接收使用相同的原文字段。内部意图、提示和任意对象均不进入结果。
export function cliPlanOriginal(
  material: CliMaterial,
  text: string,
  constraints: Readonly<Record<string, unknown>>,
  hook: Readonly<Record<string, unknown>>
): Extract<CliOriginal, { kind: "rule" }> {
  const result: Extract<CliOriginal, { kind: "rule" }> = {
    kind: "rule",
    id: material.id,
    revision: material.revision,
    text
  };
  for (const key of ["author_note", "perspective", "pov", "tone"] as const) {
    const value = constraints[key];
    if (typeof value === "string") result[key] = value;
  }
  for (const key of ["ending", "ending_hook"] as const) {
    const value = hook[key];
    if (typeof value === "string") result[key] = value;
  }
  return result;
}

// 按 Unicode 码点统计实际交付的文字。来源编号、版本与问题均不挤占原文额度。
export function cliOriginalSize(item: CliOriginal): number {
  let size = 0;
  for (const [name, value] of Object.entries(item)) {
    if (name === "kind" || name === "id" || typeof value !== "string") continue;
    for (let i = 0; i < value.length; i++) {
      if ((value.codePointAt(i) ?? 0) > 0xffff) i++;
      if (++size > CLI_TEXT_LIMIT) return size;
    }
  }
  return size;
}

export const CliContextSchema = z.strictObject({
  question: Question,
  basis_id: UuidSchema,
  materials: z
    .array(Original)
    .max(16)
    .refine(
      (items) =>
        new Set(items.map((m) => m.kind + ":" + m.id)).size === items.length &&
        items.reduce((n, m) => n + cliOriginalSize(m), 0) <= CLI_TEXT_LIMIT
    )
});
export type CliContext = z.infer<typeof CliContextSchema>;

export const CliOperationIdSchema = z.uuidv7().toLowerCase();
export const CliContributionRequestSchema = z.strictObject({
  basis_id: UuidSchema.toLowerCase(),
  kind: CliKindSchema,
  executor: CliExecutorSchema.optional(),
  text: PostgresTextSchema.refine((text) => text.trim() !== "" && Array.from(text).length <= CLI_TEXT_LIMIT)
});
export type CliContributionRequest = z.infer<typeof CliContributionRequestSchema>;
export const CliContributionReceiptSchema = z.strictObject({
  operation_id: CliOperationIdSchema,
  contribution_id: UuidSchema,
  project_id: UuidSchema,
  chapter_id: UuidSchema.nullable(),
  basis_id: UuidSchema,
  kind: CliKindSchema,
  executor: CliExecutorSchema.optional(),
  source: z.literal("external_cli"),
  created_at: IsoDateSchema
});
export type CliContributionReceipt = z.infer<typeof CliContributionReceiptSchema>;

// 只有作者点开一份具体建议时才读取原问题、依据引用和交回全文。列表及工具回执均不带正文。
export const CliContributionDetailSchema = CliContributionReceiptSchema.extend({
  question: Question,
  materials: CliMaterialsSchema,
  text: CliContributionRequestSchema.shape.text,
  stale: z.boolean()
});
export type CliContributionDetail = z.infer<typeof CliContributionDetailSchema>;

const BaseTurn = z.strictObject({ basis_id: UuidSchema.toLowerCase(), expected_revision: Revision });
export const CliDirectorChatSchema = BaseTurn.extend({
  client_message_id: UuidSchema.toLowerCase(),
  content: DirectorMessageCreateRequestSchema.shape.content
});
export const CliDirectorReplySchema = BaseTurn.extend({
  content: PostgresTextSchema.refine((text) => text.trim().length > 0),
  executor: CliExecutorSchema
});
const TurnReceipt = z.strictObject({
  operation_id: CliOperationIdSchema,
  turn_id: UuidSchema,
  basis_id: UuidSchema,
  project_id: UuidSchema,
  source: z.literal("external_cli"),
  conversation_revision: Revision,
  created_at: IsoDateSchema
});
export const CliChatReceiptSchema = TurnReceipt.extend({
  operation: z.literal("cli.director.chat"),
  content: CliDirectorChatSchema.shape.content,
  client_message_id: UuidSchema
});
export const CliReplyReceiptSchema = TurnReceipt.extend({
  operation: z.literal("cli.director.reply"),
  executor: CliExecutorSchema.optional(),
  user_message_id: UuidSchema,
  assistant_message_id: UuidSchema,
  user_sequence: Revision.positive(),
  assistant_sequence: Revision.positive()
}).refine(
  (r) =>
    r.assistant_sequence === r.conversation_revision &&
    r.user_sequence + 1 === r.assistant_sequence &&
    r.user_message_id !== r.assistant_message_id
);
export const CliTurnReceiptSchema = z.discriminatedUnion("operation", [
  CliChatReceiptSchema,
  CliReplyReceiptSchema
]);
export const CliReceiptSchema = z.union([CliContributionReceiptSchema, CliTurnReceiptSchema]);
export type CliTurnReceipt = z.infer<typeof CliTurnReceiptSchema>;
export type CliReceipt = z.infer<typeof CliReceiptSchema>;
