/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：验证章节冲突 wire current 映射的 API 或外部适配集成边界。
 */

/**
 * 章节冲突 current 的 domain→wire 映射：锁定三种快照形状、内部字段剔除，以及每条分支都经共享 schema
 * 校验。纯映射测试，不连 PG/Gitea。
 */
import { describe, expect, it } from "vitest";
import { DraftPatchRequestSchema } from "@narrative-maestro/shared";
import { manuscriptCopy } from "../../packages/core/src/services/material-snapshot.ts";

import type { ChapterConflictErrorCode, ChapterRecord } from "@narrative-maestro/core";

import { draftToResource, toChapterConflictCurrent } from "../../apps/api/src/lib/wire/chapter-mapper.ts";

const TS = new Date("2026-07-16T01:02:03.000Z");
const DRAFT_TS = new Date("2026-07-16T04:05:06.000Z");
const CHAPTER_ID = "00000000-0000-7000-8000-000000000200";
const PROJECT_ID = "00000000-0000-7000-8000-000000000100";
const VOLUME_ID = "00000000-0000-7000-8000-000000000150";
const DRAFT_SESSION_ID = "00000000-0000-7000-8000-000000000300";

const chapter: ChapterRecord = {
  id: CHAPTER_ID,
  tenantId: "00000000-0000-7000-8000-000000000010",
  projectId: PROJECT_ID,
  volumeId: VOLUME_ID,
  chapterNumber: 7,
  filePath: "chapters/v01/ch007.md",
  title: "潮汐之后",
  status: "DRAFTING",
  draftSubstate: "paused",
  gitRef: "9fceb02d0ae598e95dc970b74767f19372d61af8",
  currentVersionId: null,
  storyArcId: null,
  summary: "不得进入 wire current 的内部摘要",
  draftContentTemp: "未发布正文",
  draftRevision: 4,
  draftSessionId: DRAFT_SESSION_ID,
  draftUpdatedAt: DRAFT_TS,
  draftBaseChapterRevision: 2,
  draftBaseGitRef: "abcdeff",
  revision: 3,
  deletedAt: null,
  createdAt: TS,
  updatedAt: TS
};

describe("draftToResource", () => {
  it("PATCH 请求和 UUID 列回读对同一工作稿生成完全相同的原件", () => {
    const body = DraftPatchRequestSchema.parse({
      draft_revision: 3,
      chapter_revision: 3,
      base_git_ref: null,
      draft_session_id: "018F0000-ABCD-7000-8000-00000000FACE",
      draft_content_temp: "甲A",
      client_updated_at: TS.toISOString()
    });
    const saved = {
      ...chapter,
      draftContentTemp: body.draft_content_temp,
      draftSessionId: body.draft_session_id
    };
    const read = { ...saved, draftSessionId: saved.draftSessionId.toLowerCase() };
    expect(manuscriptCopy(saved)).toEqual(manuscriptCopy(read));
    expect(manuscriptCopy(saved).original).toMatchObject({
      content: "甲A",
      draftSessionId: read.draftSessionId
    });
  });

  it("完整草稿只含八个公开字段，空串不会被当作无草稿", () => {
    expect(draftToResource({ ...chapter, draftContentTemp: "" })).toEqual({
      chapter_id: CHAPTER_ID,
      draft_content_temp: "",
      draft_revision: 4,
      draft_base_chapter_revision: 2,
      draft_base_git_ref: "abcdeff",
      draft_session_id: DRAFT_SESSION_ID,
      draft_updated_at: DRAFT_TS.toISOString(),
      has_unpublished_draft: true
    });
  });

  it("拒绝六种内部不一致，不能自动清除元数据或臆造草稿来源", () => {
    for (let mask = 1; mask < 7; mask++) {
      expect(() =>
        draftToResource({
          ...chapter,
          draftContentTemp: mask & 4 ? "" : null,
          draftSessionId: mask & 2 ? DRAFT_SESSION_ID : null,
          draftUpdatedAt: mask & 1 ? DRAFT_TS : null
        })
      ).toThrow();
    }
  });
});

describe("toChapterConflictCurrent", () => {
  it("revision_conflict → ChapterSummary，不含正文、latest_review 或 domain 内部字段", () => {
    const current = toChapterConflictCurrent("chapter.revision_conflict", chapter);

    expect(current).toEqual({
      id: CHAPTER_ID,
      project_id: PROJECT_ID,
      volume_id: VOLUME_ID,
      chapter_number: 7,
      title: "潮汐之后",
      status: "DRAFTING",
      draft_substate: "paused",
      git_ref: chapter.gitRef,
      revision: 3,
      draft_revision: 4,
      draft_updated_at: DRAFT_TS.toISOString(),
      has_unpublished_draft: true,
      created_at: TS.toISOString(),
      updated_at: TS.toISOString()
    });
    expect(current).not.toHaveProperty("content_markdown");
    expect(current).not.toHaveProperty("latest_review");
    expect(current).not.toHaveProperty("tenantId");
    expect(current).not.toHaveProperty("summary");
  });

  it.each(["chapter.draft_revision_conflict", "chapter.draft_base_conflict"] as const)(
    "%s → DraftConflictCurrent",
    (code) => {
      expect(toChapterConflictCurrent(code, chapter)).toEqual({
        chapter_id: CHAPTER_ID,
        draft_revision: 4,
        draft_content_temp: "未发布正文",
        draft_updated_at: DRAFT_TS.toISOString(),
        draft_base_chapter_revision: 2,
        draft_base_git_ref: "abcdeff",
        draft_session_id: DRAFT_SESSION_ID
      });
    }
  );

  it("git_ref_conflict → GitRefConflictCurrent，且不访问外部系统补 latest_version", () => {
    const current = toChapterConflictCurrent("chapter.git_ref_conflict", chapter);

    expect(current).toEqual({
      chapter_id: CHAPTER_ID,
      chapter_revision: 3,
      git_ref: chapter.gitRef
    });
    expect(current).not.toHaveProperty("latest_version");
  });

  it.each<ChapterConflictErrorCode>([
    "chapter.revision_conflict",
    "chapter.draft_revision_conflict",
    "chapter.draft_base_conflict",
    "chapter.git_ref_conflict"
  ])("$code 分支都经共享 schema.parse 校验", (code) => {
    expect(() => toChapterConflictCurrent(code, { ...chapter, revision: 0, draftRevision: 0 })).toThrow();
  });
});
