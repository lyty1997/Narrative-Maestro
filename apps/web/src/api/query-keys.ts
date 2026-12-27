/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：集中生成 M1 React Query key，并规范化会改变服务端返回集合的查询输入。
 */

import { RuleListFiltersSchema } from "@narrative-maestro/shared";
import type { z } from "zod";

// query key 的 null 表示未筛选；HTTP 入站继续使用 shared schema 的 optional 语义。
const RuleQueryFiltersSchema = RuleListFiltersSchema.extend({
  chapter_number: RuleListFiltersSchema.shape.chapter_number.unwrap().nullable().optional(),
  volume_id: RuleListFiltersSchema.shape.volume_id.unwrap().nullable().optional()
});
export type RuleQueryFilters = z.input<typeof RuleQueryFiltersSchema>;

export interface CanonicalRuleListFilters {
  readonly chapter_number: number | null;
  readonly volume_id: string | null;
}

export type QueryKeyContractFailure = "invalid_rule_filters" | "missing_chapter_content_mode";

export class QueryKeyContractError extends Error {
  override readonly name = "QueryKeyContractError";
  readonly reason: QueryKeyContractFailure;

  constructor(reason: QueryKeyContractFailure, message: string) {
    super(message);
    this.reason = reason;
  }
}

export function canonicalizeRuleListFilters(filters: RuleQueryFilters = {}): CanonicalRuleListFilters {
  const parsed = RuleQueryFiltersSchema.safeParse(filters);
  if (!parsed.success) {
    throw new QueryKeyContractError(
      "invalid_rule_filters",
      "Rule list filters 必须先通过 shared RuleListFiltersSchema"
    );
  }
  return {
    chapter_number: parsed.data.chapter_number ?? null,
    volume_id: parsed.data.volume_id ?? null
  };
}

const ruleListRootKey = (projectId: string) => ["rules", "list", projectId] as const;
const chapterDiffRootKey = (chapterId: string) => ["chapters", "diff", chapterId] as const;
const chapterDetailRootKey = (chapterId: string) => ["chapters", "detail", chapterId] as const;

function chapterDetailKey(
  chapterId: string,
  includeContent: boolean
): readonly ["chapters", "detail", string, { readonly include_content: boolean }] {
  if (typeof includeContent !== "boolean") {
    throw new QueryKeyContractError(
      "missing_chapter_content_mode",
      "Chapter detail query key 必须显式声明 includeContent boolean"
    );
  }
  return [...chapterDetailRootKey(chapterId), { include_content: includeContent }] as const;
}

export const qk = {
  authMe: ["auth", "me"] as const,
  projects: () => ["projects", "list"] as const,
  project: (projectId: string) => ["projects", "detail", projectId] as const,
  projectReconciliation: (projectId: string) => ["projects", "reconciliation", projectId] as const,
  directorMessages: (projectId: string) => ["director", "messages", projectId] as const,
  directorWorkspaceMessages: (projectId: string) => ["director", "workspace-messages", projectId] as const,
  directorInput: (projectId: string) => ["director", "input", projectId] as const,
  directorExternalInput: (projectId: string) => ["director", "input", projectId, "external"] as const,
  directorChapterInput: (projectId: string, chapterId: string) =>
    ["director", "input", projectId, chapterId] as const,
  directorMessageEvidence: (projectId: string) => ["director", "message-evidence", projectId] as const,
  directorPendingTurn: (projectId: string) => ["director", "pending-turn", projectId] as const,
  outlineTree: (projectId: string) => ["outline", "tree", projectId] as const,
  // prefix only：用于失效同项目全部 Rule filter 变体，禁止拿它直接发 query。
  rulesRoot: ruleListRootKey,
  chapterRule: (projectId: string, chapterId: string) =>
    [...ruleListRootKey(projectId), "chapter", chapterId] as const,
  ruleLink: (projectId: string, ruleId: string) => [...ruleListRootKey(projectId), "link", ruleId] as const,
  rules: (projectId: string, filters: RuleQueryFilters = {}) =>
    [...ruleListRootKey(projectId), canonicalizeRuleListFilters(filters)] as const,
  chapters: (projectId: string) => ["chapters", "list", projectId] as const,
  // prefix only：用于同时失效 metadata-only / include-content 两种详情，禁止拿它直接发 query。
  chapterRoot: chapterDetailRootKey,
  chapter: chapterDetailKey,
  chapterDraft: (chapterId: string) => ["chapters", "draft", chapterId] as const,
  chapterVersions: (chapterId: string) => ["chapters", "versions", chapterId] as const,
  chapterVersionContent: (chapterId: string, sha: string) =>
    ["chapters", "versions", chapterId, sha] as const,
  chapterDiff: (chapterId: string, baseSha: string, headSha: string) =>
    [...chapterDiffRootKey(chapterId), baseSha, headSha] as const
} as const;

export function isRuleLinkKey(key: unknown): boolean {
  return (
    Array.isArray(key) && key.length === 5 && key[0] === "rules" && key[1] === "list" && key[3] === "link"
  );
}

export function isChapterRuleKey(key: unknown, chapterId?: string): boolean {
  return (
    Array.isArray(key) &&
    key.length === 5 &&
    key[0] === "rules" &&
    key[1] === "list" &&
    key[3] === "chapter" &&
    (chapterId === undefined || key[4] === chapterId)
  );
}

/** 本章访问已被撤销时同时覆盖详情、草稿、历史正文和比较。前缀只用于匹配与清理。 */
export function chapterReadPrefixes(chapterId: string): readonly (readonly string[])[] {
  return [
    qk.chapterRoot(chapterId),
    qk.chapterDraft(chapterId),
    qk.chapterVersions(chapterId),
    chapterDiffRootKey(chapterId)
  ];
}

export type ProjectListQueryKey = ReturnType<typeof qk.projects>;
export type ProjectDetailQueryKey = ReturnType<typeof qk.project>;
export type OutlineTreeQueryKey = ReturnType<typeof qk.outlineTree>;
export type RuleListQueryKey = ReturnType<typeof qk.rules>;
export type ChapterListQueryKey = ReturnType<typeof qk.chapters>;
export type ChapterVersionListKey = ReturnType<typeof qk.chapterVersions>;
export type ChapterDetailQueryKey = ReturnType<typeof qk.chapter>;
