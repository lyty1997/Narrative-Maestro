/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：定义共享 API 错误的共享 wire schema、DTO 与输入边界。
 */

/**
 * M1 错误码 ABI（前后端共享，不能随意改名）。
 *
 * 归属（F5）：本文件出「错误码枚举 + code→httpStatus 映射表」，纯类型 + 数据、无行为；
 * M1.A.06 的 `AppError(code, params, httpStatus, logMessage?)` 在其上实现行为。
 * HTTP 响应只返回 `error_code` + `params`，中文文案只在前端 i18n。
 *
 * 对齐真相源：`docs/backend/api/m1-api-contract.md §9`（错误码矩阵）+ `§2`（错误响应契约）。
 */
import { z } from "zod";

import type { UUIDv7 } from "./common.ts";
import {
  ContentSafetyBlockedParamsSchema,
  ContentSafetyBlockedSnapshotSchema,
  ContentSafetyBlockedTermSchema,
  MAX_BLOCKED_TERMS_SNAPSHOT
} from "./content-safety.ts";
import { JsonObjectSchema } from "./json-object.ts";

// ── 错误码全集（§9 矩阵；用 as const 元组做单源，下方 ErrorCode / schema / 状态表都从它派生）──
export const ERROR_CODES = [
  "request.validation_failed",
  "request.rate_limit_exceeded",
  "request.body_too_large",
  "request.accept_header_required",
  "request.invalid_cursor",
  "request.idempotency_required",
  "request.invalid_idempotency_key",
  "request.idempotency_in_progress",
  "request.idempotency_conflict",
  "auth.session_expired",
  "auth.session_already_active",
  "auth.csrf_invalid",
  "auth.dev_provider_disabled",
  "auth.invite_invalid",
  "auth.author_setup_unavailable",
  "auth.author_setup_changed",
  "cli.grant_invalid",
  "cli.scope_denied",
  "cli.resource_not_found",
  "cli.basis_changed",
  "cli.pair_used",
  "cli.handoff_changed",
  "project.not_found",
  "project.title_conflict",
  "project.invalid_transition",
  "project.minimum_structure_missing",
  "director.writing_not_found",
  "director.turn_in_progress",
  "director.proposal_stale",
  "director.turn_superseded",
  "director.message_id_conflict",
  "director.side_thread_anchor_not_found",
  "director.side_thread_not_found",
  "director.side_thread_already_open",
  "director.side_thread_id_conflict",
  "director.side_thread_turn_in_progress",
  "director.side_thread_message_id_conflict",
  "director.side_thread_limit_reached",
  "template.not_found",
  "outline.not_found",
  "outline.revision_conflict",
  "outline.order_conflict",
  "outline.has_children",
  "rule.not_found",
  "rule.chapter_conflict",
  "rule.revision_conflict",
  "volume.not_found",
  "chapter.not_found",
  "chapter.number_conflict",
  "chapter.revision_conflict",
  "chapter.draft_revision_conflict",
  "chapter.draft_base_conflict",
  "chapter.git_ref_conflict",
  "chapter.invalid_transition",
  "chapter.streaming_locked",
  "chapter.edit_not_allowed",
  "review.git_ref_mismatch",
  "review.auto_request_not_found",
  "review.intent_requires_review",
  "review.report_not_found",
  "review.report_stale",
  "content_safety.blocked",
  "content_safety.revert_blocked",
  "quota.daily_token_limit_reached",
  "quota.project_monthly_cost_limit_reached",
  "llm.gateway_circuit_tripped",
  "gitea.unavailable",
  "gitea.version_not_found",
  "system.dependency_unavailable",
  "system.unknown"
] as const;

export type ErrorCode = (typeof ERROR_CODES)[number];
export const ErrorCodeSchema = z.enum(ERROR_CODES);

// code → 默认 HTTP status（§9 第二列）。类型 Record<ErrorCode, number> 强制穷尽：漏一个 code 编译失败。
export const ERROR_HTTP_STATUS: Readonly<Record<ErrorCode, number>> = {
  "request.validation_failed": 400,
  "request.rate_limit_exceeded": 429,
  "request.body_too_large": 413,
  "request.accept_header_required": 400,
  "request.invalid_cursor": 400,
  "request.idempotency_required": 400,
  "request.invalid_idempotency_key": 400,
  "request.idempotency_in_progress": 409,
  "request.idempotency_conflict": 409,
  "auth.session_expired": 401,
  "auth.session_already_active": 409,
  "auth.csrf_invalid": 403,
  "auth.dev_provider_disabled": 403,
  "auth.invite_invalid": 403,
  "auth.author_setup_unavailable": 404,
  "auth.author_setup_changed": 409,
  "cli.grant_invalid": 401,
  "cli.scope_denied": 403,
  "cli.resource_not_found": 404,
  "cli.basis_changed": 409,
  "cli.pair_used": 409,
  "cli.handoff_changed": 409,
  "project.not_found": 404,
  "project.title_conflict": 409,
  "project.invalid_transition": 409,
  "project.minimum_structure_missing": 422,
  "director.writing_not_found": 404,
  "director.turn_in_progress": 409,
  "director.proposal_stale": 409,
  "director.turn_superseded": 409,
  "director.message_id_conflict": 409,
  "director.side_thread_anchor_not_found": 404,
  "director.side_thread_not_found": 404,
  "director.side_thread_already_open": 409,
  "director.side_thread_id_conflict": 409,
  "director.side_thread_turn_in_progress": 409,
  "director.side_thread_message_id_conflict": 409,
  "director.side_thread_limit_reached": 422,
  "template.not_found": 404,
  "outline.not_found": 404,
  "outline.revision_conflict": 409,
  "outline.order_conflict": 409,
  "outline.has_children": 409,
  "rule.not_found": 404,
  "rule.chapter_conflict": 409,
  "rule.revision_conflict": 409,
  "volume.not_found": 404,
  "chapter.not_found": 404,
  "chapter.number_conflict": 409,
  "chapter.revision_conflict": 409,
  "chapter.draft_revision_conflict": 409,
  "chapter.draft_base_conflict": 409,
  "chapter.git_ref_conflict": 409,
  "chapter.invalid_transition": 409,
  "chapter.streaming_locked": 423,
  "chapter.edit_not_allowed": 422,
  "review.git_ref_mismatch": 409,
  "review.auto_request_not_found": 404,
  "review.intent_requires_review": 422,
  "review.report_not_found": 404,
  "review.report_stale": 409,
  "content_safety.blocked": 422,
  "content_safety.revert_blocked": 422,
  "quota.daily_token_limit_reached": 429,
  "quota.project_monthly_cost_limit_reached": 429,
  "llm.gateway_circuit_tripped": 503,
  "gitea.unavailable": 503,
  "gitea.version_not_found": 404,
  "system.dependency_unavailable": 503,
  "system.unknown": 500
};

// ── 409 冲突错误码子集（§2.2a）；`current` 的具体形状由各域 DTO 提供 ──
export const CONFLICT_ERROR_CODES = [
  "outline.revision_conflict",
  "rule.revision_conflict",
  "chapter.revision_conflict",
  "chapter.draft_revision_conflict",
  "chapter.draft_base_conflict",
  "chapter.git_ref_conflict"
] as const satisfies readonly ErrorCode[];
export type ConflictErrorCode = (typeof CONFLICT_ERROR_CODES)[number];

// ── 内容合规拦截错误码子集：共用同一份 blocked_terms 高亮封套，仅 error_code 不同以驱动前端差异化引导文案 ──
// `content_safety.blocked`（publish/L1：请编辑当前正文再提交）与 `content_safety.revert_blocked`（revert：
// 违禁内容在目标历史版本里、无法"编辑该版本"，引导改选其他版本 / 从当前正文重编发布）。前端据 error_code 分流 i18n。
export const CONTENT_SAFETY_ERROR_CODES = [
  "content_safety.blocked",
  "content_safety.revert_blocked"
] as const satisfies readonly ErrorCode[];
export type ContentSafetyBlockedErrorCode = (typeof CONTENT_SAFETY_ERROR_CODES)[number];

// params 只允许可序列化标量（§2.2a：Record<string, string|number|boolean|null>）。
export type ErrorParams = Readonly<Record<string, string | number | boolean | null>>;
export const ErrorParamsSchema = z.unknown().transform((value, ctx): ErrorParams | typeof z.NEVER => {
  try {
    const object = JsonObjectSchema.safeParse(value);
    if (object.success) {
      const snapshot: Record<string, string | number | boolean | null> = {};
      for (const [key, item] of Object.entries(object.data)) {
        if (
          item !== null &&
          typeof item !== "string" &&
          typeof item !== "boolean" &&
          !(typeof item === "number" && Number.isFinite(item))
        ) {
          ctx.addIssue({ code: "custom", path: [key], message: "错误参数必须是有限 JSON 标量" });
          return z.NEVER;
        }
        Object.defineProperty(snapshot, key, { value: item, enumerable: true });
      }
      return snapshot;
    }
  } catch {
    // 代理或 getter 抛错时按普通校验失败处理，不将异常穿透到错误响应边界。
  }
  ctx.addIssue({ code: "custom", message: "错误参数必须是可安全读取的对象" });
  return z.NEVER;
});

// ── 错误响应封套（后端产出 → 前端 i18n 渲染）──
export interface ErrorResponse {
  error_code: ErrorCode;
  params: ErrorParams;
  request_id: UUIDv7;
  trace_id: UUIDv7;
}

// 409 冲突封套：额外带服务端当前值快照 `current`，供前端对比 / 覆盖 / 放弃（§2.2a）。
export interface ConflictErrorResponse<C extends ConflictErrorCode, TCurrent> {
  error_code: C;
  params: ErrorParams;
  current: TCurrent;
  request_id: UUIDv7;
  trace_id: UUIDv7;
}

// 内容合规失败持久化体：不含 request/trace（重放时按当次请求注入），但保留前端高亮所需的命中快照。
export const ContentSafetyBlockedFailureBodySchema = z
  .object({
    // publish 与 revert 复用同一封套结构，error_code 二选一（见 CONTENT_SAFETY_ERROR_CODES）；
    // 冻结体在 idempotent-uow 由 err.code 派生，replay 时按此枚举校验回放。
    error_code: z.enum(CONTENT_SAFETY_ERROR_CODES),
    params: ContentSafetyBlockedParamsSchema,
    blocked_terms_truncated: z.boolean(),
    blocked_terms: z.array(ContentSafetyBlockedTermSchema).min(1).max(MAX_BLOCKED_TERMS_SNAPSHOT)
  })
  .strict()
  .superRefine((body, ctx) => {
    const snapshot = ContentSafetyBlockedSnapshotSchema.safeParse({
      severity: body.params.severity,
      blocked_terms_count: body.params.blocked_terms_count,
      blocked_terms_truncated: body.blocked_terms_truncated,
      blocked_terms: body.blocked_terms
    });
    if (!snapshot.success) {
      ctx.addIssue({
        code: "custom",
        path: ["blocked_terms"],
        message: "内容安全 remediation 快照的 count/severity/truncated 或上限不自洽"
      });
    }
  });
export type ContentSafetyBlockedFailureBody = Readonly<z.infer<typeof ContentSafetyBlockedFailureBodySchema>>;

export type ContentSafetyBlockedErrorResponse = ContentSafetyBlockedFailureBody & {
  readonly request_id: UUIDv7;
  readonly trace_id: UUIDv7;
};
