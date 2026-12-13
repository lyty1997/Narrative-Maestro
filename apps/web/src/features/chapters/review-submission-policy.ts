/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：统一章节发布、回退和作者意图侧栏的重审判定与请求字段。
 */

import {
  HookDesignSchema,
  ReviewReportSummarySchema,
  RuleResourceSchema,
  type ChapterPublishRequest,
  type RuleResource
} from "@narrative-maestro/shared";
import { z } from "zod";

const OperationSchema = z.enum(["publish", "revert"]);
const SubmitSchema = z.boolean();

export interface ReviewSubmissionInput {
  readonly operation: z.infer<typeof OperationSchema>;
  // 调用者提供同章的服务端快照。展示顺序、表单值、时间和启发式都不参与审核依据。
  readonly currentRule: unknown;
  readonly latestReport: unknown;
}

type RuleIdentity = Readonly<Pick<RuleResource, "id" | "revision">>;
type Reason =
  | "rule_unavailable"
  | "missing_report"
  | "legacy_report"
  | "unknown_basis"
  | "rule_changed"
  | "intents_changed"
  | "exact";

export interface ReviewSubmissionPolicy {
  readonly operation: ReviewSubmissionInput["operation"];
  readonly rule: RuleIdentity | null;
  readonly reason: Reason;
  readonly canConfirm: boolean;
  readonly forced: boolean;
  readonly defaultSubmit: boolean;
  readonly canDisable: boolean;
}

export type ReviewSubmissionFields =
  | Readonly<
      Pick<
        Extract<ChapterPublishRequest, { submit_for_review: true }>,
        "submit_for_review" | "review_rule_id" | "review_rule_revision"
      >
    >
  | Readonly<{ submit_for_review: false }>;

const CurrentRuleSchema = RuleResourceSchema.pick({ id: true, revision: true }).extend({
  hook_design: HookDesignSchema
});

function sameRule(a: RuleIdentity, b: RuleIdentity): boolean {
  return a.id.toLowerCase() === b.id.toLowerCase() && a.revision === b.revision;
}

function compareReport(rule: RuleIdentity, intentIds: readonly string[], latest: unknown): Reason {
  if (latest === null || latest === undefined) return "missing_report";
  const report = ReviewReportSummarySchema.safeParse(latest);
  if (!report.success) return "unknown_basis";
  const {
    reviewed_rule_id: id,
    reviewed_rule_revision: revision,
    reviewed_author_intent_ids: reviewed
  } = report.data;
  // 共享合同只允许旧报告全部省略，部分字段已由 safeParse 拒绝。
  if (id === undefined || revision === undefined || reviewed === undefined) return "legacy_report";
  if (!sameRule(rule, { id, revision })) return "rule_changed";
  // 与后端 requireReviewedCurrentRule 同步，只比较持久化的原始 ID 序列。
  if (
    reviewed.length !== intentIds.length ||
    reviewed.some((value, index) => value.toLowerCase() !== intentIds[index]?.toLowerCase())
  ) {
    return "intents_changed";
  }
  return "exact";
}

export function deriveReviewSubmissionPolicy(input: ReviewSubmissionInput): ReviewSubmissionPolicy {
  const operation = OperationSchema.parse(input.operation);
  const current = CurrentRuleSchema.safeParse(input.currentRule);
  const rule = current.success
    ? Object.freeze({ id: current.data.id, revision: current.data.revision })
    : null;
  const reason =
    current.success && rule !== null
      ? compareReport(
          rule,
          current.data.hook_design.author_intents?.map((intent) => intent.id) ?? [],
          input.latestReport
        )
      : "rule_unavailable";
  const forced = reason !== "exact";
  return Object.freeze({
    operation,
    rule,
    reason,
    canConfirm: rule !== null,
    forced,
    defaultSubmit: forced || operation === "revert",
    canDisable: !forced
  });
}

// 以确认时重新读取的依据判定。旧弹窗只能证明用户看过哪条 Rule，不能授权跳过新的审核要求。
export function buildReviewSubmissionFields(
  current: ReviewSubmissionInput,
  selected: ReviewSubmissionPolicy,
  submitForReview: boolean
): ReviewSubmissionFields {
  const policy = deriveReviewSubmissionPolicy(current);
  if (
    selected.operation !== policy.operation ||
    selected.rule === null ||
    policy.rule === null ||
    !sameRule(selected.rule, policy.rule)
  ) {
    throw new Error("章节规则不可用或版本已变化，请刷新后重新确认");
  }
  if (SubmitSchema.parse(submitForReview)) {
    return {
      submit_for_review: true,
      review_rule_id: policy.rule.id,
      review_rule_revision: policy.rule.revision
    };
  }
  if (!selected.canDisable || !policy.canDisable) {
    throw new Error("无法证明最新规则已经审核，必须重新提交审核");
  }
  return { submit_for_review: false };
}
