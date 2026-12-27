/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：实现章节应用服务流程及其业务不变量。
 */

/**
 * ChapterService facade（§8.2 / §8.3 / §8.5）：组合「写链」「基础章节读」「版本读链」为对外单一门面。
 *
 * 草稿写入、发布/回退、历史读取和审核决策各自持有事务逻辑。具体实现与设计抉择分见各子模块；跨存储一致性模型见 chapter-publish-spec §3.5。
 */
import type { AutoReviewSummary } from "@narrative-maestro/shared";

import type {
  ChapterId,
  CommandContext,
  Page,
  ProjectId,
  RequestContext,
  TenantContext
} from "../context.ts";
import type {
  IdempotentOutcome,
  TenantDb,
  WithIdempotentUnitOfWork,
  WithTenantTransaction
} from "../db/transaction.ts";
import type { CreateChapterReviewDecisionCommand } from "../domain/commands.ts";
import type { LastDraftAdoption } from "../repositories/material-repository.ts";
import type { CurrentChapterApproval } from "../repositories/chapter-version-repository.ts";
import type { ChapterCatalog } from "../repositories/catalog-repository.ts";
import { readChapterPlan, type SelectedRule } from "./chapter-plan.ts";
import type { ChapterRecord, RuleRecord } from "../domain/records.ts";
import type { ReviewReportRecord } from "../domain/review-report.ts";
import { DomainError } from "../errors.ts";
import type { ChapterListQuery } from "../repositories/chapter-repository.ts";
import { createDraftWriteMethods, type DraftDiscardResult, type DraftWriteMethods } from "./chapter-draft.ts";
import { readAutoReviewSummary } from "./auto-review-projection.ts";
import type { AutoReviewWakeSink } from "./auto-review-trigger.ts";
import { type ChapterReviewDecisionResult, createChapterReviewDecision } from "./chapter-review-decision.ts";
import {
  chapterWriteInvariant,
  type ChapterConflictCurrentMapper,
  type ChapterConflictErrorCode
} from "./chapter-conflict.ts";
import {
  callGitea,
  type ChapterPublishResult,
  requireOwningProject,
  requireVisibleChapter
} from "./chapter-service-support.ts";
import type { ContentSafetyService } from "./content-safety-service.ts";
import type { GitContentStore } from "./git-content-store.ts";
import type { GitHistoryReader } from "./git-history-reader.ts";
import {
  type ChapterVersionContent,
  type ChapterVersionDiff,
  type ChapterVersionListItem,
  type ChapterVersionReadMethods,
  createChapterVersionReadMethods
} from "./chapter-version-read.ts";
import { type ChapterWriteMethods, createChapterOp } from "./chapter-version-write.ts";
import { publishChapter } from "./chapter-publish.ts";
import { revertChapter } from "./chapter-revert.ts";
import { canWriteLockedDraft } from "./draft-write-guard.ts";

// re-export 结果类型：拆分前它们定义并导出在本文件，包根 `export * from "./services/chapter-service.ts"`
// 据此把它们暴露给 apps/api 的 wire mapper。拆分后类型迁到子模块，此处 re-export 保公开面不变（不改 index.ts）。
export type { ChapterPublishResult, ChapterVersionContent, ChapterVersionDiff, ChapterVersionListItem };
export type { ChapterConflictErrorCode };
export type { ChapterReviewDecisionResult, DraftDiscardResult };

export interface ChapterWorkbench extends CurrentChapterApproval {
  readonly lastAdoption?: LastDraftAdoption | null;
  readonly draftEditable?: boolean;
  readonly review: AutoReviewSummary | null;
  readonly report: ReviewReportRecord | null;
}

export interface ChapterDetail {
  readonly chapter: ChapterRecord;
  readonly latestReview: ReviewReportRecord | null;
  readonly autoReview?: AutoReviewSummary;
}

export interface ChapterWithContent extends ChapterDetail {
  readonly content: string;
}

export type ChapterDraft = Readonly<
  Pick<
    ChapterRecord,
    | "id"
    | "draftContentTemp"
    | "draftRevision"
    | "draftSessionId"
    | "draftUpdatedAt"
    | "draftBaseChapterRevision"
    | "draftBaseGitRef"
  >
>;

// 对外服务契约：写方法组 + 版本读方法组（各自 spec 见子模块）+ 基础章节读（getChapter/listChapters）。
// 继承 ChapterWriteMethods / ChapterVersionReadMethods 而非重抄签名 → 子模块工厂返回类型与本契约同源、不漂移。
export interface ChapterService extends ChapterWriteMethods, ChapterVersionReadMethods, DraftWriteMethods {
  // 读：不存在 / 软删 / 跨租户 → chapter.not_found；列章节先校验 project 属租户（跨租户 404 而非空列表）。
  getWorkbench(
    ctx: TenantContext,
    chapterId: ChapterId,
    includeAdoptions?: boolean,
    includeDraftEligibility?: boolean
  ): Promise<ChapterWorkbench>;
  getCatalog(ctx: TenantContext, projectId: ProjectId): Promise<ChapterCatalog>;
  getChapterPlan(
    ctx: TenantContext,
    chapterId: ChapterId
  ): Promise<{
    projectId: ProjectId;
    chapterId: ChapterId;
    rule: SelectedRule | null;
  }>;
  getChapter(ctx: TenantContext, chapterId: ChapterId): Promise<ChapterRecord>;
  getDraft(ctx: TenantContext, chapterId: ChapterId): Promise<ChapterDraft>;
  // API 详情读取：在同一 tenant transaction 返回章节与最近未删除审核报告。
  getChapterDetail(ctx: TenantContext, chapterId: ChapterId): Promise<ChapterDetail>;
  // include_content=true 专用：短 PG 事务取权威 git_ref/repo/path，事务外读 Gitea；无当前版本按 version_not_found。
  getChapterWithContent(ctx: TenantContext, chapterId: ChapterId): Promise<ChapterWithContent>;
  listChapters(
    ctx: TenantContext,
    projectId: ProjectId,
    query: ChapterListQuery
  ): Promise<Page<ChapterRecord>>;
  // 独立用户授权：仅 USER_REVIEW + 当前 revision + 最新报告可推进三个用户终态。
  createReviewDecision(
    ctx: TenantContext,
    requestContext: RequestContext,
    command: CreateChapterReviewDecisionCommand,
    opts: CommandContext
  ): Promise<IdempotentOutcome<ChapterReviewDecisionResult>>;
}

export interface ChapterServiceDeps {
  readonly withTenantTransaction: WithTenantTransaction;
  readonly withIdempotentUnitOfWork: WithIdempotentUnitOfWork;
  // 章节正文读/幂等提交端口（A.11-P2）：publish/revert 钩子注入真 GiteaClient（同实例亦实现 GitRepoProvisioner）。
  readonly gitContentStore: GitContentStore;
  // publish L3 内容安全检查；扫描通过后才允许调用 gitContentStore。
  readonly contentSafetyService: ContentSafetyService;
  // commit 历史读端口（A.11-P4）：listVersions/getVersion 取 commit message 用（同实例 GiteaClient）。
  readonly gitHistoryReader: GitHistoryReader;
  // domain ChapterRecord → JSON-safe 资源快照（A.08 路由注入真实 wire mapper；core 不 import wire DTO）。
  readonly toChapterSnapshot: (chapter: ChapterRecord) => unknown;
  readonly toDraftDiscardSnapshot: (result: DraftDiscardResult) => unknown;
  // 用户决策结果（章节 + 最新报告）→ ChapterResource；成功快照必须包含 latest_review。
  readonly toChapterReviewDecisionSnapshot: (result: ChapterReviewDecisionResult) => unknown;
  // publish 结果 → ChapterVersionResource 快照（边界注入；幂等重放与首次响应用同一份映射，core 不 import wire DTO）。
  readonly toChapterVersionSnapshot: (result: ChapterPublishResult) => unknown;
  // 章节乐观锁与草稿来源冲突 → JSON-safe current（API 边界注入经 Zod 校验的 wire mapper）。
  readonly toChapterConflictCurrent: ChapterConflictCurrentMapper;
  readonly toRuleConflictCurrent: (rule: Readonly<RuleRecord>) => unknown;
  readonly autoReviewWakeSink?: AutoReviewWakeSink;
  readonly onBackgroundError?: (context: string, error: unknown) => void;
}

async function requireStableChapterDetail(tx: TenantDb, chapterId: ChapterId): Promise<ChapterRecord> {
  const chapter = await requireVisibleChapter(tx, chapterId);
  if (chapter.status !== "REVIEWING") return chapter;
  // 成功结算需更新章节行；短事务内先持锁，使 REVIEWING 与 request/status 投影属于同一条版本线。
  const locked = await tx.chapters.lockChapterForReviewDecision(chapterId);
  if (locked !== null) return locked;
  await requireVisibleChapter(tx, chapterId);
  throw chapterWriteInvariant("章节详情读取无法锁定仍可见的 REVIEWING 章节");
}

export function createChapterService(deps: Readonly<ChapterServiceDeps>): ChapterService {
  // ChapterServiceDeps 是子模块窄 deps（ChapterWriteDeps / ChapterVersionReadDeps）的结构超集，直接传入。
  // 写链三操作是独立函数（createChapterOp / publishChapter / revertChapter），在此绑定 deps 组合进门面；
  // 版本读三方法由工厂返回后展开。
  const versionRead = createChapterVersionReadMethods(deps);
  const drafts = createDraftWriteMethods(deps);
  async function getWorkbench(
    ctx: TenantContext,
    chapterId: ChapterId,
    includeAdoptions = false,
    includeDraftEligibility = false
  ): Promise<ChapterWorkbench> {
    return deps.withTenantTransaction(
      ctx,
      async (tx) => {
        const current = await tx.chapterVersions.readCurrentApproval(chapterId);
        if (!current) throw new DomainError("chapter.not_found", { params: { chapter_id: chapterId } });
        const { chapter } = current;
        const summary = await readAutoReviewSummary(ctx, tx, chapter);
        const report =
          chapter.currentVersionId === null || chapter.gitRef === null
            ? null
            : await tx.reviewReports.findLatestByChapter(chapter.projectId, chapter.id, chapter.gitRef);
        return {
          ...current,
          report,
          review: summary ?? null,
          ...(includeAdoptions && {
            lastAdoption: await tx.materials.latestAdoption(chapter.projectId, chapter.id)
          }),
          ...(includeDraftEligibility && { draftEditable: await canWriteLockedDraft(tx, ctx, chapter) })
        };
      },
      { readSnapshot: true }
    );
  }
  function getChapter(ctx: TenantContext, chapterId: ChapterId): Promise<ChapterRecord> {
    return deps.withTenantTransaction(ctx, async (tx) => {
      const chapter = await requireVisibleChapter(tx, chapterId);
      // 项目软删 / 不存在时章节同样不可见；统一返回 chapter.not_found，不外露归属项目状态（#66）。
      await requireOwningProject(tx, chapter.projectId, chapterId);
      return chapter;
    });
  }

  // 在 key 与请求摘要核对之后复查草稿读取权。冻结快照可能早于软删除，不能靠旧请求继续读取正文。
  // 这里仅用当下的可见性，重放的负载、状态及来源始终使用原始快照。
  async function checkDraftReplay<T>(
    ctx: TenantContext,
    chapterId: ChapterId,
    operation: Promise<IdempotentOutcome<T>>
  ): Promise<IdempotentOutcome<T>> {
    const outcome = await operation;
    if (!outcome.replayed || outcome.responseStatus !== 409) return outcome;
    const body = outcome.responseBody;
    if (
      typeof body === "object" &&
      body !== null &&
      "error_code" in body &&
      (body.error_code === "chapter.draft_revision_conflict" ||
        body.error_code === "chapter.draft_base_conflict")
    ) {
      await getChapter(ctx, chapterId);
    }
    return outcome;
  }

  return {
    createChapter: (ctx, requestContext, command, opts) =>
      createChapterOp(deps, ctx, requestContext, command, opts),
    publish: (ctx, requestContext, command, opts) =>
      checkDraftReplay(ctx, command.chapterId, publishChapter(deps, ctx, requestContext, command, opts)),
    revert: (ctx, requestContext, command, opts) => revertChapter(deps, ctx, requestContext, command, opts),
    createReviewDecision: (ctx, requestContext, command, opts) =>
      createChapterReviewDecision(deps, ctx, requestContext, command, opts),
    ...versionRead,
    ...drafts,
    discardDraft: (ctx, requestContext, command, opts) =>
      checkDraftReplay(ctx, command.chapterId, drafts.discardDraft(ctx, requestContext, command, opts)),

    getChapter,
    getWorkbench,
    getChapterPlan(ctx, chapterId) {
      return deps.withTenantTransaction(
        ctx,
        async (tx) => {
          const chapter = await requireVisibleChapter(tx, chapterId);
          await requireOwningProject(tx, chapter.projectId, chapterId);
          const rule = await readChapterPlan(tx, chapter);
          return { projectId: chapter.projectId, chapterId: chapter.id, rule };
        },
        { readSnapshot: true }
      );
    },
    getCatalog(ctx, projectId) {
      return deps.withTenantTransaction(ctx, async (tx) => {
        const catalog = await tx.catalog.read(projectId);
        if (!catalog) throw new DomainError("project.not_found", { params: { project_id: projectId } });
        return catalog;
      });
    },
    async getDraft(ctx, chapterId) {
      // 工作流可能在保存后继续前进。恢复仅读章节同一行的 L2 快照，不依赖可编辑状态、Git 或审核进度。
      const {
        id,
        draftContentTemp,
        draftRevision,
        draftSessionId,
        draftUpdatedAt,
        draftBaseChapterRevision,
        draftBaseGitRef
      } = await getChapter(ctx, chapterId);
      return {
        id,
        draftContentTemp,
        draftRevision,
        draftSessionId,
        draftUpdatedAt,
        draftBaseChapterRevision,
        draftBaseGitRef
      };
    },

    getChapterDetail(ctx, chapterId) {
      return deps.withTenantTransaction(ctx, async (tx) => {
        const chapter = await requireStableChapterDetail(tx, chapterId);
        await requireOwningProject(tx, chapter.projectId, chapterId);
        const latestReview = await tx.reviewReports.findLatestByChapter(chapter.projectId, chapter.id);
        const autoReview = await readAutoReviewSummary(ctx, tx, chapter);
        return { chapter, latestReview, ...(autoReview === undefined ? {} : { autoReview }) };
      });
    },

    async getChapterWithContent(ctx, chapterId) {
      const read = await deps.withTenantTransaction(ctx, async (tx) => {
        const chapter = await requireStableChapterDetail(tx, chapterId);
        const project = await requireOwningProject(tx, chapter.projectId, chapterId);
        const latestReview = await tx.reviewReports.findLatestByChapter(chapter.projectId, chapter.id);
        const autoReview = await readAutoReviewSummary(ctx, tx, chapter);
        if (chapter.gitRef === null) {
          throw new DomainError("gitea.version_not_found", {
            params: { chapter_id: chapterId, sha: null }
          });
        }
        return {
          chapter,
          latestReview,
          ...(autoReview === undefined ? {} : { autoReview }),
          gitRepoPath: project.gitRepoPath,
          filePath: chapter.filePath,
          gitRef: chapter.gitRef
        };
      });
      const file = await callGitea("getChapterWithContent getFile", () =>
        deps.gitContentStore.getFile(read.gitRepoPath, read.filePath, read.gitRef)
      );
      if (file === null) {
        throw new DomainError("gitea.version_not_found", {
          params: { chapter_id: chapterId, sha: read.gitRef }
        });
      }
      return {
        chapter: read.chapter,
        latestReview: read.latestReview,
        ...(read.autoReview === undefined ? {} : { autoReview: read.autoReview }),
        content: file.content
      };
    },

    listChapters(ctx, projectId, query) {
      return deps.withTenantTransaction(ctx, async (tx) => {
        // 先校验 project 属租户：跨租户 / 不存在表现为 404，而非「空章节列表」（§8.5）。
        const project = await tx.projects.findProjectById(projectId);
        if (project?.deletedAt !== null) {
          throw new DomainError("project.not_found", { params: { project_id: projectId } });
        }
        return tx.chapters.listChapters(projectId, query);
      });
    }
  };
}
