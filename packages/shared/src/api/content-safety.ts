/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：定义内容安全扫描结果与前端高亮定位所需的共享契约。
 */

import { z } from "zod";

import { PostgresTextSchema } from "./postgres.ts";

export const CONTENT_SAFETY_SOURCES = ["chat_input", "chapter_draft", "inspiration", "commit"] as const;
export const ContentSafetySourceSchema = z.enum(CONTENT_SAFETY_SOURCES);
export type ContentSafetySource = z.infer<typeof ContentSafetySourceSchema>;

export const CONTENT_SAFETY_SEVERITIES = ["critical", "warning"] as const;
export const ContentSafetySeveritySchema = z.enum(CONTENT_SAFETY_SEVERITIES);
export type ContentSafetySeverity = z.infer<typeof ContentSafetySeveritySchema>;

export const ContentSafetyPositionSchema = z
  .object({
    start: z.number().int().min(0),
    end: z.number().int().positive()
  })
  .strict()
  .refine((position) => position.end > position.start, {
    message: "内容安全位置必须是非空 UTF-16 半开区间"
  });
export interface ContentSafetyPosition {
  readonly start: number;
  readonly end: number;
}

/**
 * 单个 term 命中位置的上限（F4，#19）。命中超过此数时扫描端按正文顺序保留前 N 处、其余截断。
 * 上限只约束高亮定位量，不改变阻断判定（`ok` / `blocked_terms_count` / severity 汇总不受影响）；
 * 目的是防止超大正文里高频短词把命中快照、响应体与 EventStore occurrence 撑爆。
 * 扫描端（core 的 content-safety-service）与本 schema 共用此常量，保证截断阈值与校验上限严格一致。
 */
export const MAX_POSITIONS_PER_TERM = 100;
export const MAX_BLOCKED_TERMS_SNAPSHOT = 256;
export const MAX_BLOCKED_POSITIONS_SNAPSHOT = 4_096;

export const ContentSafetyBlockedTermSchema = z
  .object({
    term: PostgresTextSchema.min(1).max(200),
    severity: ContentSafetySeveritySchema,
    category: z
      .string()
      .min(1)
      .max(64)
      .regex(/^[a-z][a-z0-9_]*$/),
    positions: z.array(ContentSafetyPositionSchema).min(1).max(MAX_POSITIONS_PER_TERM)
  })
  .strict();
export interface ContentSafetyBlockedTerm {
  readonly term: string;
  readonly severity: ContentSafetySeverity;
  readonly category: string;
  readonly positions: readonly ContentSafetyPosition[];
}

const ContentSafetyBlockedSnapshotFields = {
  severity: ContentSafetySeveritySchema,
  blocked_terms_count: z.number().int().min(1).max(10_000),
  blocked_terms_truncated: z.boolean(),
  blocked_terms: z.array(ContentSafetyBlockedTermSchema).min(1).max(MAX_BLOCKED_TERMS_SNAPSHOT)
} as const;

interface ContentSafetyBlockedSnapshotCandidate {
  readonly severity: ContentSafetySeverity;
  readonly blocked_terms_count: number;
  readonly blocked_terms_truncated: boolean;
  readonly blocked_terms: readonly ContentSafetyBlockedTerm[];
}

function validateBlockedSnapshot(
  snapshot: ContentSafetyBlockedSnapshotCandidate,
  ctx: z.RefinementCtx
): void {
  if (new Set(snapshot.blocked_terms.map((blocked) => blocked.term)).size !== snapshot.blocked_terms.length) {
    ctx.addIssue({
      code: "custom",
      path: ["blocked_terms"],
      message: "blocked_terms 不得包含重复 term"
    });
  }
  const retainedPositions = snapshot.blocked_terms.reduce(
    (total, blocked) => total + blocked.positions.length,
    0
  );
  if (retainedPositions > MAX_BLOCKED_POSITIONS_SNAPSHOT) {
    ctx.addIssue({
      code: "custom",
      path: ["blocked_terms"],
      message: "blocked_terms 的 positions 总数超过 remediation 快照上限"
    });
  }
  if (snapshot.blocked_terms_count < snapshot.blocked_terms.length) {
    ctx.addIssue({
      code: "custom",
      path: ["blocked_terms_count"],
      message: "blocked_terms_count 不得小于快照 term 数"
    });
  }
  if (!snapshot.blocked_terms_truncated && snapshot.blocked_terms_count !== snapshot.blocked_terms.length) {
    ctx.addIssue({
      code: "custom",
      path: ["blocked_terms_truncated"],
      message: "未截断快照的 blocked_terms_count 必须等于快照 term 数"
    });
  }
  const retainedHasCritical = snapshot.blocked_terms.some((blocked) => blocked.severity === "critical");
  const retainedSeverity: ContentSafetySeverity = retainedHasCritical ? "critical" : "warning";
  const allTermsRetained = snapshot.blocked_terms_count === snapshot.blocked_terms.length;
  if (allTermsRetained) {
    if (snapshot.severity !== retainedSeverity) {
      ctx.addIssue({
        code: "custom",
        path: ["severity"],
        message: "所有 term 均保留时 severity 必须等于快照最高等级"
      });
    }
  } else if (retainedHasCritical && snapshot.severity !== "critical") {
    ctx.addIssue({
      code: "custom",
      path: ["severity"],
      message: "真实最高 severity 不得低于 remediation 快照"
    });
  }
}

export const ContentSafetyBlockedSnapshotSchema = z
  .object({
    ...ContentSafetyBlockedSnapshotFields
  })
  .strict()
  .superRefine(validateBlockedSnapshot);
export interface ContentSafetyBlockedSnapshot {
  readonly severity: ContentSafetySeverity;
  readonly blocked_terms_count: number;
  readonly blocked_terms_truncated: boolean;
  readonly blocked_terms: readonly ContentSafetyBlockedTerm[];
}

export const ContentSafetyResultSchema = z.discriminatedUnion("ok", [
  z
    .object({
      ok: z.literal(true),
      blocked_terms: z.array(ContentSafetyBlockedTermSchema).max(0)
    })
    .strict(),
  z
    .object({
      ok: z.literal(false),
      ...ContentSafetyBlockedSnapshotFields
    })
    .strict()
    .superRefine(validateBlockedSnapshot)
]);
export type ContentSafetyResult =
  | {
      readonly ok: true;
      readonly blocked_terms: readonly ContentSafetyBlockedTerm[];
    }
  | ({ readonly ok: false } & ContentSafetyBlockedSnapshot);

export const ContentSafetyBlockedParamsSchema = z
  .object({
    source: ContentSafetySourceSchema,
    severity: ContentSafetySeveritySchema,
    blocked_terms_count: z.number().int().min(1).max(10_000)
  })
  .strict();
export interface ContentSafetyBlockedParams {
  readonly source: ContentSafetySource;
  readonly severity: ContentSafetySeverity;
  readonly blocked_terms_count: number;
}
