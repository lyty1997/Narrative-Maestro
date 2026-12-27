/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：把项目、章节与草稿基础状态映射为保守展示标签，不替业务 feature 决定动作权限。
 */

import {
  ChapterStatusSchema,
  DraftSubstateSchema,
  ProjectStatusSchema,
  type ChapterStatus,
  type DraftSubstate,
  type ProjectStatus
} from "@narrative-maestro/shared";

export type StatusTone = "neutral" | "info" | "progress" | "success" | "warning" | "danger";
export type StatusDomain = "project" | "chapter" | "draft";

export interface KnownStatusPresentation<TDomain extends StatusDomain, TStatus> {
  readonly kind: "known";
  readonly domain: TDomain;
  readonly status: TStatus;
  readonly label: string;
  readonly tone: StatusTone;
  /** 已知状态仍由消费 feature 的动作矩阵判定写权限，共享层不作授权。 */
  readonly actionAuthority: "feature";
}

export interface UnknownStatusPresentation<TDomain extends StatusDomain> {
  readonly kind: "unknown";
  readonly domain: TDomain;
  readonly label: string;
  readonly tone: "neutral";
  /** 未知或畸形状态必须保持只读，调用方不能用默认值开放写操作。 */
  readonly actionAuthority: "none";
}

export type ProjectStatusPresentation =
  KnownStatusPresentation<"project", ProjectStatus> | UnknownStatusPresentation<"project">;
export type ChapterStatusPresentation =
  KnownStatusPresentation<"chapter", ChapterStatus> | UnknownStatusPresentation<"chapter">;
export type DraftStatusPresentation =
  KnownStatusPresentation<"draft", DraftSubstate> | UnknownStatusPresentation<"draft">;

interface StatusLabel {
  readonly label: string;
  readonly tone: StatusTone;
}

export const PROJECT_STATUS_LABELS = {
  INSPIRATION: { label: "灵感构思", tone: "info" },
  OUTLINE: { label: "大纲规划", tone: "info" },
  RULES: { label: "章节安排", tone: "info" },
  KNOWLEDGE_GRAPH: { label: "知识图谱", tone: "progress" },
  WRITING: { label: "章节创作", tone: "progress" },
  COMPLETED: { label: "已完成", tone: "success" },
  ONBOARDING: { label: "初始化中", tone: "progress" },
  IMPORT_ANALYSIS: { label: "导入分析", tone: "progress" }
} as const satisfies Readonly<Record<ProjectStatus, StatusLabel>>;

export const CHAPTER_STATUS_LABELS = {
  BACKLOG: { label: "待创作", tone: "neutral" },
  DRAFTING: { label: "生成草稿", tone: "progress" },
  REVIEWING: { label: "审核中", tone: "progress" },
  USER_REVIEW: { label: "待作者审核", tone: "warning" },
  APPROVED: { label: "已通过", tone: "success" },
  REVISING: { label: "修订中", tone: "warning" },
  BLOCKED: { label: "已暂停生成", tone: "danger" }
} as const satisfies Readonly<Record<ChapterStatus, StatusLabel>>;

export const DRAFT_STATUS_LABELS = {
  none: { label: "未在生成", tone: "neutral" },
  streaming: { label: "正在生成", tone: "progress" },
  paused: { label: "生成已暂停", tone: "warning" },
  done: { label: "生成完成", tone: "success" }
} as const satisfies Readonly<Record<"none" | Exclude<DraftSubstate, null>, StatusLabel>>;

function knownStatus<TDomain extends StatusDomain, TStatus>(
  domain: TDomain,
  status: TStatus,
  presentation: StatusLabel
): KnownStatusPresentation<TDomain, TStatus> {
  return {
    kind: "known",
    domain,
    status,
    label: presentation.label,
    tone: presentation.tone,
    actionAuthority: "feature"
  };
}

export function presentProjectStatus(status: unknown): ProjectStatusPresentation {
  const result = ProjectStatusSchema.safeParse(status);
  if (!result.success) {
    return {
      kind: "unknown",
      domain: "project",
      label: "阶段待确认",
      tone: "neutral",
      actionAuthority: "none"
    };
  }
  return knownStatus("project", result.data, PROJECT_STATUS_LABELS[result.data]);
}

export function presentChapterStatus(status: unknown): ChapterStatusPresentation {
  const result = ChapterStatusSchema.safeParse(status);
  if (!result.success) {
    return {
      kind: "unknown",
      domain: "chapter",
      label: "未知章节状态",
      tone: "neutral",
      actionAuthority: "none"
    };
  }
  return knownStatus("chapter", result.data, CHAPTER_STATUS_LABELS[result.data]);
}

export function presentDraftStatus(status: unknown): DraftStatusPresentation {
  const result = DraftSubstateSchema.safeParse(status);
  if (!result.success) {
    return {
      kind: "unknown",
      domain: "draft",
      label: "未知草稿状态",
      tone: "neutral",
      actionAuthority: "none"
    };
  }
  const presentation = result.data === null ? DRAFT_STATUS_LABELS.none : DRAFT_STATUS_LABELS[result.data];
  return knownStatus("draft", result.data, presentation);
}
