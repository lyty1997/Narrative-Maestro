/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：实现章节应用服务流程及其业务不变量。
 */

/**
 * ChapterService facade（§8.2 / §8.3 / §8.5）：组合「写链」「基础章节读」「版本读链」为对外单一门面。
 *
 * #41 拆分后本文件只做三件事：① 声明对外契约 ChapterService / ChapterServiceDeps；② 组合三个方法组
 * （chapter-version-write.ts 的 create/publish/revert + 本文件的 getChapter/listChapters + chapter-version-read.ts
 * 的 listVersions/getVersion/diffVersions）；③ re-export 结果类型，保持包根 `export *` 的公开面与拆分前一致。
 * 具体实现与设计抉择分见各子模块；跨存储一致性模型见 chapter-publish-spec §3.5。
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
import type { CreateChapterReviewDecisionCommand, SaveDraftCommand } from "../domain/commands.ts";
import type { ChapterRecord, RuleRecord } from "../domain/records.ts";
import type { ReviewReportRecord } from "../domain/review-report.ts";
import { DomainError } from "../errors.ts";
import type { ChapterListQuery, DraftSaveResult } from "../repositories/chapter-repository.ts";
import { DraftRevisionConflictError } from "../repositories/pg/errors.ts";
import { readAutoReviewSummary } from "./auto-review-projection.ts";
import type { AutoReviewWakeSink } from "./auto-review-trigger.ts";
import { type ChapterReviewDecisionResult, createChapterReviewDecision } from "./chapter-review-decision.ts";
import {
  chapterWriteInvariant,
  makeChapterConflictError,
  type ChapterConflictCurrentMapper,
  type ChapterConflictErrorCode
} from "./chapter-conflict.ts";
import {
  buildChapterFilePath,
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

// re-export 结果类型：拆分前它们定义并导出在本文件，包根 `export * from "./services/chapter-service.ts"`
// 据此把它们暴露给 apps/api 的 wire mapper。拆分后类型迁到子模块，此处 re-export 保公开面不变（不改 index.ts）。
export type { ChapterPublishResult, ChapterVersionContent, ChapterVersionDiff, ChapterVersionListItem };
export type { ChapterConflictErrorCode };
export type { ChapterReviewDecisionResult };

export interface ChapterDetail {
  readonly chapter: ChapterRecord;
  readonly latestReview: ReviewReportRecord | null;
  readonly autoReview?: AutoReviewSummary;
}

export interface ChapterWithContent extends ChapterDetail {
  readonly content: string;
}

export type ChapterDraft = Readonly<
  Pick<ChapterRecord, "id" | "draftContentTemp" | "draftRevision" | "draftSessionId" | "draftUpdatedAt">
>;

// 对外服务契约：写方法组 + 版本读方法组（各自 spec 见子模块）+ 基础章节读（getChapter/listChapters）。
// 继承 ChapterWriteMethods / ChapterVersionReadMethods 而非重抄签名 → 子模块工厂返回类型与本契约同源、不漂移。
export interface ChapterService extends ChapterWriteMethods, ChapterVersionReadMethods {
  // 读：不存在 / 软删 / 跨租户 → chapter.not_found；列章节先校验 project 属租户（跨租户 404 而非空列表）。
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
  // L2 草稿保存（#19）：draft_revision 乐观锁写 draft_content_temp，不推进主 revision；非幂等（无 Idempotency-Key）。
  // 状态门禁仅 USER_REVIEW / APPROVED，其余 chapter.edit_not_allowed(422)；锁失配 chapter.draft_revision_conflict(409, 带 current)。
  // 不扫内容安全（L2 高频草稿，违禁内容由 L3 publish/revert 兜底，见 content-safety.md）。
  saveDraft(ctx: TenantContext, command: SaveDraftCommand): Promise<DraftSaveResult>;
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
  // 用户决策结果（章节 + 最新报告）→ ChapterResource；成功快照必须包含 latest_review。
  readonly toChapterReviewDecisionSnapshot: (result: ChapterReviewDecisionResult) => unknown;
  // publish 结果 → ChapterVersionResource 快照（边界注入；幂等重放与首次响应用同一份映射，core 不 import wire DTO）。
  readonly toChapterVersionSnapshot: (result: ChapterPublishResult) => unknown;
  // 三类章节乐观锁冲突 → JSON-safe current（API 边界注入经 Zod 校验的 wire mapper）。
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
  function getChapter(ctx: TenantContext, chapterId: ChapterId): Promise<ChapterRecord> {
    return deps.withTenantTransaction(ctx, async (tx) => {
      const chapter = await requireVisibleChapter(tx, chapterId);
      // 项目软删 / 不存在时章节同样不可见；统一返回 chapter.not_found，不外露归属项目状态（#66）。
      await requireOwningProject(tx, chapter.projectId, chapterId);
      return chapter;
    });
  }

  return {
    createChapter: (ctx, requestContext, command, opts) =>
      createChapterOp(deps, ctx, requestContext, command, opts),
    publish: (ctx, requestContext, command, opts) => publishChapter(deps, ctx, requestContext, command, opts),
    revert: (ctx, requestContext, command, opts) => revertChapter(deps, ctx, requestContext, command, opts),
    createReviewDecision: (ctx, requestContext, command, opts) =>
      createChapterReviewDecision(deps, ctx, requestContext, command, opts),
    ...versionRead,

    getChapter,
    async getDraft(ctx, chapterId) {
      // 工作流可能在保存后继续前进。恢复仅读章节同一行的 L2 快照，不依赖可编辑状态、Git 或审核进度。
      const { id, draftContentTemp, draftRevision, draftSessionId, draftUpdatedAt } = await getChapter(
        ctx,
        chapterId
      );
      return { id, draftContentTemp, draftRevision, draftSessionId, draftUpdatedAt };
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
          filePath: buildChapterFilePath(chapter.chapterNumber),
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
    },

    saveDraft(ctx, command) {
      return deps.withTenantTransaction(ctx, async (tx) => {
        let chapter = await requireVisibleChapter(tx, command.chapterId);
        // 归属项目须可见（项目软删 / 不存在 → 章节按 not_found，不外露项目状态，#66）。
        await requireOwningProject(tx, chapter.projectId, command.chapterId);
        // 状态门禁必须与草稿 UPDATE 位于同一行锁临界区：否则并发 submit_for_review 可在本次读后把状态
        // 改为 REVIEWING、但保持 draft_revision 不变，使旧 saveDraft 仍命中并错误返回 200。
        const locked = await tx.chapters.lockChapterForDraftSave(command.chapterId);
        if (locked === null) {
          // 并发软删按现有可见性语义返回 not_found；仍可见却锁不到则是 Repository 不变量损坏。
          await requireVisibleChapter(tx, command.chapterId);
          throw chapterWriteInvariant(
            `saveDraft 无条件锁行返回 null，但同事务重读章节仍可见：${command.chapterId}`
          );
        }
        chapter = locked;
        // 状态门禁仍落 service 层（不变量守卫不依赖前端只渲染入口按钮，#14/#15 教训）：仅 USER_REVIEW / APPROVED 可编辑草稿。
        if (chapter.status !== "USER_REVIEW" && chapter.status !== "APPROVED") {
          throw new DomainError("chapter.edit_not_allowed", {
            params: { chapter_id: command.chapterId, status: chapter.status }
          });
        }
        try {
          // L2 草稿不扫内容安全（高频写入，违禁内容由 L3 publish/revert commit hook 兜底，见 content-safety.md）。
          return await tx.chapters.saveDraft({
            chapterId: command.chapterId,
            draftContentTemp: command.draftContentTemp,
            expectedDraftRevision: command.expectedDraftRevision,
            draftSessionId: command.draftSessionId
          });
        } catch (err) {
          if (!(err instanceof DraftRevisionConflictError)) throw err;
          // 草稿锁失配（多 tab / 多设备并发保存）→ 重读现状构造必带 current 的 chapter.draft_revision_conflict。
          // 重读若已不可见（并发软删）→ requireVisibleChapter 抛 chapter.not_found，语义正确（章节已消失）。
          const current = await requireVisibleChapter(tx, command.chapterId);
          if (current.draftRevision === command.expectedDraftRevision) {
            // 锁值仍等于 expected 却更新 0 行：实现不变量损坏而非客户端冲突 → fail closed 500，不写畸形 409。
            throw chapterWriteInvariant(
              `saveDraft 更新 0 行但重读 draft_revision 仍等于 expected：${command.chapterId}`
            );
          }
          throw makeChapterConflictError(deps.toChapterConflictCurrent, {
            code: "chapter.draft_revision_conflict",
            chapter: current,
            expectedRevision: command.expectedDraftRevision
          });
        }
      });
    }
  };
}
