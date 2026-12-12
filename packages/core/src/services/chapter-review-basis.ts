/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：冻结发布与回退跨存储恢复所需的审核基线。
 */
import { FrozenReviewBasisV1Schema, UuidSchema } from "@narrative-maestro/shared";
import type { FrozenReviewBasisV1 } from "@narrative-maestro/shared";
import { z } from "zod";

import type { CommandContext, TenantContext } from "../context.ts";
import type { TenantDb, WithTenantTransaction } from "../db/transaction.ts";
import type { PublishChapterCommand, RevertChapterCommand } from "../domain/commands.ts";
import type { ChapterRecord, RuleRecord } from "../domain/records.ts";
import { ConflictDomainError, DomainError } from "../errors.ts";
import { reviewSubmissionStream } from "./auto-review-trigger.ts";
import { freezeReviewBasis } from "./frozen-review-basis.ts";

type ReviewCommand = Readonly<PublishChapterCommand | RevertChapterCommand>;
type VersionOperation = "chapter.publish" | "chapter.revert";

const OperationContextSchema = z
  .object({
    v: z.literal(1),
    operation: z.enum(["chapter.publish", "chapter.revert"]),
    chapter_id: UuidSchema,
    chapter_revision: z.number().int().positive().max(2_147_483_647),
    project_id: UuidSchema.nullable(),
    volume_id: UuidSchema.nullable(),
    chapter_number: z.number().int().positive().max(2_147_483_647).nullable(),
    review_basis: FrozenReviewBasisV1Schema.nullable()
  })
  .strict()
  .refine((value) => {
    const present = [value.project_id, value.volume_id, value.chapter_number, value.review_basis].filter(
      (part) => part !== null
    ).length;
    return present === 0 || present === 4;
  });

export type ChapterReviewOperationContext = z.infer<typeof OperationContextSchema>;

function belongsToChapter(rule: Readonly<RuleRecord>, chapter: Readonly<ChapterRecord>): boolean {
  return (
    rule.projectId === chapter.projectId &&
    rule.volumeId === chapter.volumeId &&
    rule.chapterNumber === chapter.chapterNumber
  );
}

/** 候选不抛资源错误：begin 先决定 replay/conflict，首次执行再给出原有资源错误。 */
export async function prepareChapterReviewContext(
  withTenantTransaction: WithTenantTransaction,
  ctx: TenantContext,
  operation: VersionOperation,
  command: ReviewCommand,
  opts: CommandContext
): Promise<ChapterReviewOperationContext> {
  const empty: ChapterReviewOperationContext = {
    v: 1,
    operation,
    chapter_id: command.chapterId,
    chapter_revision: command.chapterRevision,
    project_id: null,
    volume_id: null,
    chapter_number: null,
    review_basis: null
  };
  if (command.reviewRuleId === undefined || command.reviewRuleRevision === undefined) return empty;
  const reviewRuleId = command.reviewRuleId;
  return withTenantTransaction(ctx, async (tx) => {
    if (
      await tx.idempotency.hasOperation({
        tenantId: ctx.tenantId,
        userId: ctx.userId,
        operationType: opts.operationType,
        idempotencyKey: opts.idempotencyKey
      })
    )
      return empty;
    const chapter = await tx.chapters.findChapterById(command.chapterId);
    if (chapter?.deletedAt !== null || chapter.revision !== command.chapterRevision) return empty;
    const rule = await tx.rules.findRuleById(reviewRuleId);
    if (rule === null || !belongsToChapter(rule, chapter) || rule.revision !== command.reviewRuleRevision)
      return empty;
    try {
      return {
        ...empty,
        project_id: chapter.projectId,
        volume_id: chapter.volumeId,
        chapter_number: chapter.chapterNumber,
        review_basis: freezeReviewBasis(rule)
      };
    } catch {
      // 无法证明完整快照时不能从后来的 Rule 猜测；首次预检会响亮拒绝。
      return empty;
    }
  });
}

export function decodeChapterReviewContext(
  value: unknown,
  operation: VersionOperation,
  command: ReviewCommand
): ChapterReviewOperationContext {
  const parsed = OperationContextSchema.parse(value);
  if (
    parsed.operation !== operation ||
    parsed.chapter_id.toLowerCase() !== command.chapterId.toLowerCase() ||
    parsed.chapter_revision !== command.chapterRevision ||
    (parsed.review_basis !== null &&
      (parsed.review_basis.rule_id.toLowerCase() !== command.reviewRuleId?.toLowerCase() ||
        parsed.review_basis.rule_revision !== command.reviewRuleRevision))
  )
    throw new Error("发布审核恢复上下文与命令身份不一致");
  return parsed;
}

/** 最终事务可持有 Rule 共享锁，直到章节版本和幂等结果一起提交。 */
export async function requireReviewedCurrentRule(
  tx: TenantDb,
  chapter: Readonly<ChapterRecord>,
  lockRule: boolean
): Promise<void> {
  const rules = await tx.rules.listRules(chapter.projectId, {
    chapterNumber: chapter.chapterNumber,
    volumeId: chapter.volumeId,
    limit: 2
  });
  const candidate = rules.items[0];
  if (candidate === undefined || rules.items.length !== 1)
    throw new DomainError("review.intent_requires_review");
  const rule = lockRule ? await tx.rules.lockRuleForReviewBasis(candidate.id) : candidate;
  const report = await tx.reviewReports.findLatestByChapter(chapter.projectId, chapter.id);
  if (
    rule === null ||
    !belongsToChapter(rule, chapter) ||
    report?.reviewedRuleId !== rule.id ||
    report.reviewedRuleRevision !== rule.revision ||
    report.reviewedAuthorIntentIds === null
  )
    throw new DomainError("review.intent_requires_review");
  let intentIds: readonly string[];
  try {
    intentIds = freezeReviewBasis(rule).author_intent_ids;
  } catch {
    throw new DomainError("review.intent_requires_review");
  }
  if (
    report.reviewedAuthorIntentIds.length !== intentIds.length ||
    report.reviewedAuthorIntentIds.some((id, index) => id.toLowerCase() !== intentIds[index]?.toLowerCase())
  )
    throw new DomainError("review.intent_requires_review");
}

export async function validateChapterReviewBasis(args: {
  readonly tx: TenantDb;
  readonly chapter: Readonly<ChapterRecord>;
  readonly command: ReviewCommand;
  readonly context: Readonly<ChapterReviewOperationContext> | undefined;
  readonly toRuleConflictCurrent: (rule: Readonly<RuleRecord>) => unknown;
}): Promise<FrozenReviewBasisV1 | null> {
  const { tx, chapter, command, context } = args;
  if (!command.submitForReview) {
    await requireReviewedCurrentRule(tx, chapter, false);
    return null;
  }

  if (context?.review_basis !== null && context?.review_basis !== undefined) {
    if (
      context.project_id !== chapter.projectId ||
      context.volume_id !== chapter.volumeId ||
      context.chapter_number !== chapter.chapterNumber
    )
      throw new Error("发布审核快照的章节归属不一致");
    // publish/revert 在这段只读事务之后才会提交 Git，已存在的流冲突须在此拒绝。
    await reviewSubmissionStream(tx, chapter);
    return context.review_basis;
  }

  // 无效候选用于保留首次预检错误；如果资源随后变得有效，也绝不以 current Rule 冒充先前快照。
  const rule = command.reviewRuleId === undefined ? null : await tx.rules.findRuleById(command.reviewRuleId);
  if (rule === null || !belongsToChapter(rule, chapter))
    throw new DomainError("rule.not_found", { params: { rule_id: command.reviewRuleId ?? null } });
  if (rule.revision !== command.reviewRuleRevision) {
    let current: unknown;
    try {
      current = args.toRuleConflictCurrent(rule);
    } catch (cause) {
      throw new DomainError("system.unknown", { message: "Rule conflict current 映射失败", cause });
    }
    throw new ConflictDomainError("rule.revision_conflict", current, {
      params: {
        rule_id: rule.id,
        expected_revision: command.reviewRuleRevision ?? null,
        actual_revision: rule.revision
      }
    });
  }
  throw new DomainError("system.unknown", { message: "发布审核首次快照缺失或无法证明" });
}
