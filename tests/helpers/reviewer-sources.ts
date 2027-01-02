/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：复用 Reviewer 审核来源与冻结请求，供单测和本机长篇对照使用。
 */
import { createContextOrchestrator } from "@narrative-maestro/core";
import type {
  AssembleRequest,
  ChapterRecord,
  ContextSourcePort,
  ProjectRecord,
  ReviewerContextSourcePort,
  ReviewerTextualContextSources,
  TenantContext
} from "@narrative-maestro/core";

const IDS = {
  tenant: "00000000-0000-7000-8000-000000000001",
  user: "00000000-0000-7000-8000-000000000002",
  project: "00000000-0000-7000-8000-000000000003",
  volume: "00000000-0000-7000-8000-000000000004",
  current: "00000000-0000-7000-8000-000000000005",
  recent1: "00000000-0000-7000-8000-000000000006",
  recent2: "00000000-0000-7000-8000-000000000007",
  task: "00000000-0000-7000-8000-000000000008",
  rule: "00000000-0000-7000-8000-000000000009",
  intent: "00000000-0000-7000-8000-00000000000a",
  request: "00000000-0000-7000-8000-00000000000b"
} as const;

const NOW = new Date("2026-08-25T00:00:00.000Z");
const GIT_REF = "a".repeat(40);
const CTX: TenantContext = { tenantId: IDS.tenant, userId: IDS.user };
const REVIEW_BASIS = {
  v: 1 as const,
  rule_id: IDS.rule,
  rule_revision: 3,
  detailed_outline: "冻结的旧细纲",
  writing_constraints: { viewpoint: "第一人称" },
  hook_design: { author_intents: [{ id: IDS.intent, kind: "suspense" as const, summary: "埋下钟声" }] },
  author_intent_ids: [IDS.intent]
};

const PROJECT: ProjectRecord = {
  id: IDS.project,
  tenantId: IDS.tenant,
  title: "审核上下文项目",
  templateId: "xuanhuan",
  status: "WRITING",
  guidanceLevel: "balanced",
  autoAdvance: false,
  modelPreferences: {},
  styleConfig: {},
  monthlyCostLimitMicrounits: 30_000_000,
  currency: "CNY",
  gitRepoPath: `repos/${IDS.project}`,
  deletedAt: null,
  createdAt: NOW,
  updatedAt: NOW
};

const CHAPTER: ChapterRecord = {
  id: IDS.current,
  tenantId: IDS.tenant,
  projectId: IDS.project,
  volumeId: IDS.volume,
  chapterNumber: 3,
  filePath: "chapters/v01/ch003.md",
  title: "第三章",
  status: "REVIEWING",
  draftSubstate: null,
  gitRef: GIT_REF,
  currentVersionId: null,
  storyArcId: null,
  summary: null,
  draftContentTemp: null,
  draftRevision: 1,
  draftSessionId: null,
  draftUpdatedAt: null,
  draftBaseChapterRevision: null,
  draftBaseGitRef: null,
  revision: 7,
  deletedAt: null,
  createdAt: NOW,
  updatedAt: NOW
};

function sources(overrides: Partial<ReviewerTextualContextSources> = {}): ReviewerTextualContextSources {
  return {
    project: PROJECT,
    chapter: CHAPTER,
    currentChapter: {
      chapterId: IDS.current,
      projectId: IDS.project,
      volumeId: IDS.volume,
      chapterNumber: 3,
      title: "第三章",
      gitRef: GIT_REF,
      content: "雨停了。\n\n她推开旧宅的门。"
    },
    // 故意逆序；输出应恢复为正文顺序。
    recentChapters: [
      {
        chapterId: IDS.recent2,
        projectId: IDS.project,
        volumeId: IDS.volume,
        chapterNumber: 2,
        title: "第二章",
        gitRef: "b".repeat(40),
        content: "第二章第一段。\n\n第二章第二段。"
      },
      {
        chapterId: IDS.recent1,
        projectId: IDS.project,
        volumeId: IDS.volume,
        chapterNumber: 1,
        title: "第一章",
        gitRef: "c".repeat(40),
        content: "第一章正文。"
      }
    ],
    ...overrides
  };
}

const unusedWriterSource: ContextSourcePort = {
  loadWriterContext: () => Promise.reject(new Error("Reviewer 测试不应读取 Writer 来源"))
};

function request(overrides: Partial<AssembleRequest> = {}): AssembleRequest {
  return {
    projectId: IDS.project,
    agent: "reviewer",
    taskKind: "chapter_review",
    assemblyTemplate: "reviewer_textual",
    chapterId: IDS.current,
    chapterRevision: 7,
    gitRef: GIT_REF,
    autoReviewRequestId: IDS.request,
    inputBudgetTokens: 100_000,
    taskId: IDS.task,
    reviewerBasis: REVIEW_BASIS,
    reviewerRecentChapterRefs: [
      { chapterId: IDS.recent2, gitRef: "b".repeat(40) },
      { chapterId: IDS.recent1, gitRef: "c".repeat(40) }
    ],
    ...overrides
  };
}

function orchestrator(value: Readonly<ReviewerTextualContextSources>) {
  const reviewerSource: ReviewerContextSourcePort = {
    loadReviewerTextualContext: () => Promise.resolve(value)
  };
  return createContextOrchestrator({
    source: unusedWriterSource,
    reviewerSource,
    createTaskId: () => IDS.task,
    toRuleConflictCurrent: () => ({})
  });
}

export { IDS, CHAPTER, sources, GIT_REF, request, orchestrator, CTX, REVIEW_BASIS };
