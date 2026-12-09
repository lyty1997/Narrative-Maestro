/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：定义作者创作意图与冻结审核基线的共享运行时合同。
 */

import { z } from "zod";

import { UuidSchema } from "./common.ts";
import { ErrorCodeSchema, ErrorParamsSchema } from "./errors.ts";
import { createBoundedJsonObjectSchema } from "./json-object.ts";
import { PostgresTextSchema } from "./postgres.ts";

export const AuthorIntentKindSchema = z.enum([
  "suspense",
  "foreshadowing_setup",
  "foreshadowing_reinforce",
  "foreshadowing_payoff",
  "plot_adjustment",
  "character_change"
]);
export type AuthorIntentKind = z.infer<typeof AuthorIntentKindSchema>;

export const AuthorIntentSchema = z
  .object({
    id: UuidSchema,
    kind: AuthorIntentKindSchema,
    summary: PostgresTextSchema.trim().min(1).max(500),
    related_outline_id: UuidSchema.optional(),
    expected_payoff_chapter: z.number().int().min(1).max(100_000).optional()
  })
  .strict()
  .superRefine((intent, ctx) => {
    if (
      intent.expected_payoff_chapter !== undefined &&
      (intent.kind === "plot_adjustment" || intent.kind === "character_change")
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["expected_payoff_chapter"],
        message: "此类意图不能指定回收章节"
      });
    }
  });
export type AuthorIntent = z.infer<typeof AuthorIntentSchema>;

export const AuthorIntentListSchema = z
  .array(AuthorIntentSchema)
  .max(20)
  .superRefine((intents, ctx) => {
    const ids = new Set<string>();
    for (const [index, intent] of intents.entries()) {
      const id = intent.id.toLowerCase();
      if (ids.has(id)) {
        ctx.addIssue({ code: "custom", path: [index, "id"], message: "作者意图 ID 不得重复" });
        return;
      }
      ids.add(id);
    }
  });

export const AuthorIntentIdsSchema = z
  .array(UuidSchema)
  .max(20)
  .superRefine((ids, ctx) => {
    const seen = new Set<string>();
    for (const [index, id] of ids.entries()) {
      const normalized = id.toLowerCase();
      if (seen.has(normalized)) {
        ctx.addIssue({ code: "custom", path: [index], message: "作者意图 ID 不得重复" });
        return;
      }
      seen.add(normalized);
    }
  });

// 冻结已有事实时校验但不改写，确保历史摘要即使含首尾空白也与 Rule 原文一致。
export const HookDesignSnapshotSchema = createBoundedJsonObjectSchema(16 * 1024).superRefine((value, ctx) => {
  if (!Object.hasOwn(value, "author_intents")) return;
  const intents = AuthorIntentListSchema.safeParse(value["author_intents"]);
  if (!intents.success) {
    ctx.addIssue({ code: "custom", path: ["author_intents"], message: "作者意图列表不合法" });
  }
});

type NormalizedHookDesign = Record<string, unknown> & { author_intents?: AuthorIntent[] };

// 新入站的摘要按合同 trim；其它自有键保留，避免丢失 __proto__ 等合法 JSON 数据。
export const HookDesignSchema = HookDesignSnapshotSchema.transform((value): NormalizedHookDesign => {
  if (!Object.hasOwn(value, "author_intents")) return value;
  return { ...value, author_intents: AuthorIntentListSchema.parse(value["author_intents"]) };
});
export type HookDesign = z.infer<typeof HookDesignSchema>;

/** PATCH 只规范化新增或实际编辑的意图；逐字段不变的历史原文必须保留。 */
export function normalizeHookDesignForPatch(
  current: Readonly<Record<string, unknown>>,
  input: Readonly<Record<string, unknown>>
): Record<string, unknown> {
  const candidate = HookDesignSnapshotSchema.parse(input);
  const raw = candidate["author_intents"];
  if (raw === undefined) return candidate;
  const normalized = AuthorIntentListSchema.parse(raw);
  if (!Array.isArray(raw)) throw new Error("作者意图列表不合法");
  const previous = HookDesignSnapshotSchema.safeParse(current);
  const oldRaw: unknown = previous.success ? previous.data["author_intents"] : undefined;
  const oldById = new Map<string, Record<string, unknown>>();
  if (Array.isArray(oldRaw)) {
    for (const entry of oldRaw as unknown[]) {
      if (typeof entry !== "object" || entry === null || Array.isArray(entry)) continue;
      const record = entry as Record<string, unknown>;
      if (typeof record["id"] === "string") oldById.set(record["id"].toLowerCase(), record);
    }
  }
  const intents: unknown[] = raw.map((entry: unknown, index) => {
    const transformed = normalized[index];
    if (transformed === undefined || typeof entry !== "object" || entry === null || Array.isArray(entry)) {
      throw new Error("作者意图列表不合法");
    }
    const value = entry as Record<string, unknown>;
    const old = oldById.get(transformed.id.toLowerCase());
    const keys = Object.keys(value);
    const unchanged =
      old !== undefined &&
      keys.length === Object.keys(old).length &&
      keys.every((key) => Object.hasOwn(old, key) && Object.is(value[key], old[key]));
    return unchanged ? value : transformed;
  });
  return { ...candidate, author_intents: intents };
}

export const FrozenReviewBasisV1Schema = z
  .object({
    v: z.literal(1),
    rule_id: UuidSchema,
    rule_revision: z.number().int().min(1).max(2_147_483_647),
    detailed_outline: PostgresTextSchema.max(20_000),
    writing_constraints: createBoundedJsonObjectSchema(32 * 1024),
    hook_design: HookDesignSnapshotSchema,
    author_intent_ids: AuthorIntentIdsSchema
  })
  .strict()
  .superRefine((basis, ctx) => {
    const raw = basis.hook_design["author_intents"];
    const parsed = AuthorIntentListSchema.safeParse(raw === undefined ? [] : raw);
    // hook_design 已报告字段错误；这里仍须安全退出，不能让外层 safeParse 抛出异常。
    if (!parsed.success) return;
    const expected = parsed.data.map((intent) => intent.id);
    if (
      basis.author_intent_ids.length !== expected.length ||
      basis.author_intent_ids.some((id, index) => id.toLowerCase() !== expected[index]?.toLowerCase())
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["author_intent_ids"],
        message: "冻结的意图 ID 必须与 hook_design 按顺序一致"
      });
    }
  });
export type FrozenReviewBasisV1 = z.infer<typeof FrozenReviewBasisV1Schema>;

export const AutoReviewSourceSchema = z.enum(["writer_generated", "author_publish", "chapter_revert"]);
export type AutoReviewSource = z.infer<typeof AutoReviewSourceSchema>;

const autoReviewIdentity = { request_id: UuidSchema, source: AutoReviewSourceSchema };
export const AutoReviewSummarySchema = z.discriminatedUnion("status", [
  z.object({ status: z.literal("legacy_unresolved") }).strict(),
  z.object({ ...autoReviewIdentity, status: z.literal("queued") }).strict(),
  z.object({ ...autoReviewIdentity, status: z.literal("running"), task_id: UuidSchema }).strict(),
  z.object({ ...autoReviewIdentity, status: z.literal("retrying"), task_id: UuidSchema }).strict(),
  z
    .object({
      ...autoReviewIdentity,
      status: z.literal("failed"),
      task_id: UuidSchema,
      error_code: ErrorCodeSchema,
      params: ErrorParamsSchema
    })
    .strict()
]);
export type AutoReviewSummary = z.infer<typeof AutoReviewSummarySchema>;
