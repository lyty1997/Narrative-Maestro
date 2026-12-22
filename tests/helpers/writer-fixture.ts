/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：为 Writer 操作、流接收与对账提供同一章节及规则的测试基线。
 */

import type { ChapterResource, RuleResource } from "@narrative-maestro/shared";
import {
  deriveWriterAction,
  prepareWriterOperation,
  type WriterOperation
} from "../../apps/web/src/features/writer/action.ts";

export const PROJECT = "018f0000-0000-7000-8000-000000000101";
export const CHAPTER = "018f0000-0000-7000-8000-000000000102";
export const VOLUME = "018f0000-0000-7000-8000-000000000103";
export const RULE = "018f0000-0000-7000-8000-00000000010a";
export const OTHER = "018f0000-0000-7000-8000-000000000105";
export const TASK = "018f0000-0000-7000-8000-000000000106";
export const EVENT = "018f0000-0000-7000-8000-000000000107";
export const SHA = "a".repeat(40);

export function writerChapter(changes: Partial<ChapterResource> = {}): ChapterResource {
  return {
    id: CHAPTER,
    project_id: PROJECT,
    volume_id: VOLUME,
    chapter_number: 4,
    title: "第四章 夜雨",
    status: "BACKLOG",
    draft_substate: null,
    git_ref: null,
    revision: 2,
    draft_revision: 1,
    draft_updated_at: null,
    has_unpublished_draft: false,
    created_at: "2026-08-01T00:00:00Z",
    updated_at: "2026-08-01T00:01:00Z",
    ...changes
  };
}

export function writerReviewing(changes: Partial<ChapterResource> = {}): ChapterResource {
  return writerChapter({
    status: "REVIEWING",
    revision: 5,
    git_ref: SHA,
    auto_review: { status: "queued", source: "writer_generated", request_id: OTHER },
    ...changes
  });
}

export function writerReviewed(changes: Partial<ChapterResource> = {}): ChapterResource {
  return writerChapter({
    status: "USER_REVIEW",
    revision: 6,
    git_ref: SHA,
    latest_review: {
      id: EVENT,
      chapter_id: CHAPTER,
      reviewed_chapter_revision: 5,
      reviewed_git_ref: SHA,
      round: "textual",
      conclusion: "pass",
      issues: [],
      created_at: "2026-09-11T10:00:01Z"
    },
    ...changes
  });
}

export function writerRule(changes: Partial<RuleResource> = {}): RuleResource {
  return {
    id: RULE,
    project_id: PROJECT,
    volume_id: VOLUME,
    chapter_number: 4,
    detailed_outline: "冒雨渡江",
    writing_constraints: {},
    hook_design: {},
    revision: 7,
    ...changes
  };
}

export function writerSource(chapter = writerChapter(), rule = writerRule()) {
  const plan = { project_id: chapter.project_id, chapter_id: chapter.id, match: "position", rule };
  return { projectId: PROJECT, chapterId: CHAPTER, chapter, plan, interactive: true };
}

export function writerOperation(chapter = writerChapter(), rule = writerRule()): WriterOperation {
  const source = writerSource(chapter, rule);
  const prepared = prepareWriterOperation(deriveWriterAction(source), source);
  if (prepared.kind !== "start") throw new Error("夹具应允许开启一次新生成");
  return prepared.operation;
}
