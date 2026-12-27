/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：统一核实原章与本章安排的稳定关联，隔离旧版 API 的单次显式选用。
 */

import type { RuleId } from "../context.ts";
import type { TenantDb } from "../db/transaction.ts";
import type { RuleRecord, ChapterRecord } from "../domain/records.ts";

export type SelectedRule = RuleRecord & { readonly confirmedChapterId?: string };
export function matchesChapter(rule: Readonly<SelectedRule>, chapter: Readonly<ChapterRecord>): boolean {
  if (rule.projectId !== chapter.projectId || rule.tenantId !== chapter.tenantId) return false;
  if (rule.confirmedChapterId !== undefined) return rule.confirmedChapterId === chapter.id;
  return rule.volumeId === chapter.volumeId && rule.chapterNumber === chapter.chapterNumber;
}

export async function linkStatus(
  tx: TenantDb,
  chapter: Readonly<ChapterRecord>,
  ruleId: RuleId
): Promise<"confirmed" | "unbound" | "conflict"> {
  const links = await tx.materials.links(chapter.projectId, ruleId, chapter.id);
  if (links.length === 0) return "unbound";
  return links.length === 1 && links[0]?.chapterId === chapter.id && links[0].ruleId === ruleId
    ? "confirmed"
    : "conflict";
}

// §7 要求显式传入规则 ID。旧的单次选用只能用于尚未关联的两端，不产生长期关系。
export async function selectChapterRule(
  tx: TenantDb,
  chapter: Readonly<ChapterRecord>,
  ruleId: RuleId,
  lock = false
): Promise<SelectedRule | null> {
  const rule = lock ? await tx.rules.lockRuleForReviewBasis(ruleId) : await tx.rules.findRuleById(ruleId);
  return checkAssignment(tx, chapter, rule);
}

async function checkAssignment(tx: TenantDb, chapter: Readonly<ChapterRecord>, rule: RuleRecord | null) {
  if (rule?.projectId !== chapter.projectId || rule.tenantId !== chapter.tenantId) return null;
  const status = await linkStatus(tx, chapter, rule.id);
  if (status === "conflict") return null;
  if (status === "confirmed") return { ...rule, confirmedChapterId: chapter.id };
  return matchesChapter(rule, chapter) ? rule : null;
}

// 与显式选用同一判据。按原章读到关联后即停止位置查找，包括原安排已经不可见的情况。
export async function readChapterPlan(
  tx: TenantDb,
  chapter: Readonly<ChapterRecord>
): Promise<SelectedRule | null> {
  const link = await tx.writings.linkedPlan(chapter.projectId, chapter.id);
  if (link) return selectChapterRule(tx, chapter, link.id);
  const page = await tx.rules.listRules(chapter.projectId, {
    chapterNumber: chapter.chapterNumber,
    volumeId: chapter.volumeId,
    limit: 1
  });
  return checkAssignment(tx, chapter, page.items[0] ?? null);
}
