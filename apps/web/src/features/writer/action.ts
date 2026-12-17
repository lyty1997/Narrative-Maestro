/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：判定 Writer 新生成入口，复核点击时的章节与规则并冻结本次操作。
 */

import {
  ChapterGenerateRequestSchema,
  RuleResourceSchema,
  createUuidV7,
  type ChapterGenerateRequest,
  type ChapterResource
} from "@narrative-maestro/shared";

import type { OperationIdentity } from "../../api/client.ts";
import { createIdempotencyKey } from "../../api/idempotency.ts";
import { ChapterDetailContractError, validateChapterDetail } from "../chapters/detail-api.ts";

export interface WriterActionSource {
  readonly projectId: string;
  readonly chapterId: string;
  readonly chapter: unknown;
  // 来自 useExactRule，点击时使用 readCurrentRules() 重读，未就绪或已失效为 undefined。
  readonly rules: readonly unknown[] | undefined;
  readonly interactive: boolean;
}

interface WriterBasis {
  readonly projectId: string;
  readonly chapterId: string;
  readonly chapterNumber: number;
  readonly volumeId: string;
  readonly chapterRevision: number;
  readonly gitRef: string | null;
  readonly ruleId: string;
  readonly ruleRevision: number;
}

type WriterEntry = "initial" | "revision" | "restart";
const LABELS = {
  initial: "生成章节",
  revision: "按本章安排重新生成",
  restart: "重新生成"
} as const satisfies Record<WriterEntry, string>;

export type WriterAction =
  | { readonly kind: "hidden" | "streaming" }
  | { readonly kind: "unavailable"; readonly reason: "chapter" | "rule" | "empty_outline" }
  | {
      readonly kind: "ready";
      readonly entry: WriterEntry;
      readonly label: string;
      readonly basis: WriterBasis;
    };

export interface WriterOperation {
  readonly projectId: string;
  readonly chapterId: string;
  readonly identity: Readonly<Pick<OperationIdentity, "traceId" | "idempotencyKey">>;
  readonly body: Readonly<ChapterGenerateRequest & { model_override: null }>;
}

export type WriterPreparation =
  | { readonly kind: "start"; readonly operation: WriterOperation }
  | { readonly kind: "blocked"; readonly reason: "unavailable" | "changed" };

function writerEntry(chapter: ChapterResource): WriterEntry | "streaming" | "hidden" {
  switch (chapter.status) {
    case "BACKLOG":
      return "initial";
    case "REVISING":
      return "revision";
    case "DRAFTING":
      if (chapter.draft_substate === "paused") return "restart";
      return chapter.draft_substate === "streaming" ? "streaming" : "hidden";
    case "REVIEWING":
    case "USER_REVIEW":
    case "APPROVED":
    case "BLOCKED":
      return "hidden";
  }
}

export function deriveWriterAction(source: WriterActionSource): WriterAction {
  if (!source.interactive) return { kind: "unavailable", reason: "chapter" };
  let chapter: Readonly<ChapterResource>;
  try {
    chapter = validateChapterDetail(source.chapter, {
      chapter_id: source.chapterId,
      include_content: "false"
    });
  } catch (error) {
    if (!(error instanceof ChapterDetailContractError)) throw error;
    return { kind: "unavailable", reason: "chapter" };
  }
  if (chapter.project_id.toLowerCase() !== source.projectId)
    return { kind: "unavailable", reason: "chapter" };
  const entry = writerEntry(chapter);
  if (entry === "hidden" || entry === "streaming") return { kind: entry };
  if (chapter.has_unpublished_draft) return { kind: "hidden" };
  if (source.rules?.length !== 1) return { kind: "unavailable", reason: "rule" };
  const rule = RuleResourceSchema.safeParse(source.rules[0]);
  const volumeId = chapter.volume_id.toLowerCase();
  if (
    !rule.success ||
    rule.data.project_id.toLowerCase() !== source.projectId ||
    rule.data.volume_id.toLowerCase() !== volumeId ||
    rule.data.chapter_number !== chapter.chapter_number
  ) {
    return { kind: "unavailable", reason: "rule" };
  }
  if (!rule.data.detailed_outline.trim()) return { kind: "unavailable", reason: "empty_outline" };
  return Object.freeze({
    kind: "ready",
    entry,
    label: LABELS[entry],
    basis: Object.freeze({
      projectId: source.projectId,
      chapterId: source.chapterId,
      volumeId,
      chapterNumber: chapter.chapter_number,
      chapterRevision: chapter.revision,
      gitRef: chapter.git_ref,
      ruleId: rule.data.id.toLowerCase(),
      ruleRevision: rule.data.revision
    })
  });
}

// 只承认本页面签发的不可变对象，复制同键并替换 body 也无法进入 transport。弱引用不延长操作寿命。
const issued = new WeakSet<WriterOperation>();

export function requireWriterOperation(operation: WriterOperation): WriterOperation {
  if (!issued.has(operation)) throw new Error("章节生成请求与原操作身份不一致");
  return operation;
}

export function prepareWriterOperation(view: WriterAction, current: WriterActionSource): WriterPreparation {
  if (view.kind !== "ready") return { kind: "blocked", reason: "unavailable" };
  const latest = deriveWriterAction(current);
  if (latest.kind !== "ready" || latest.entry !== view.entry) return { kind: "blocked", reason: "changed" };
  const { basis } = latest;
  const old = view.basis;
  if (
    old.projectId !== basis.projectId ||
    old.chapterId !== basis.chapterId ||
    old.volumeId !== basis.volumeId ||
    old.chapterNumber !== basis.chapterNumber ||
    old.chapterRevision !== basis.chapterRevision ||
    old.gitRef !== basis.gitRef ||
    old.ruleId !== basis.ruleId ||
    old.ruleRevision !== basis.ruleRevision
  ) {
    return { kind: "blocked", reason: "changed" };
  }
  const body = Object.freeze({
    chapter_revision: basis.chapterRevision,
    rule_id: basis.ruleId,
    rule_revision: basis.ruleRevision,
    model_override: null
  });
  ChapterGenerateRequestSchema.parse(body);
  const operation: WriterOperation = Object.freeze({
    projectId: basis.projectId,
    chapterId: basis.chapterId,
    body,
    identity: Object.freeze({
      idempotencyKey: createIdempotencyKey("chapter.generate"),
      traceId: createUuidV7()
    })
  });
  issued.add(operation);
  return { kind: "start", operation };
}
