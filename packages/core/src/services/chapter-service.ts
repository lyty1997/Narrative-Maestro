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
import type { ChapterId, Page, ProjectId, TenantContext } from "../context.ts";
import type { WithIdempotentUnitOfWork, WithTenantTransaction } from "../db/transaction.ts";
import type { ChapterRecord } from "../domain/records.ts";
import { DomainError } from "../errors.ts";
import type { ChapterListQuery } from "../repositories/chapter-repository.ts";
import type { ChapterConflictCurrentMapper, ChapterConflictErrorCode } from "./chapter-conflict.ts";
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

export interface ChapterWithContent {
  readonly chapter: ChapterRecord;
  readonly content: string;
}

// 对外服务契约：写方法组 + 版本读方法组（各自 spec 见子模块）+ 基础章节读（getChapter/listChapters）。
// 继承 ChapterWriteMethods / ChapterVersionReadMethods 而非重抄签名 → 子模块工厂返回类型与本契约同源、不漂移。
export interface ChapterService extends ChapterWriteMethods, ChapterVersionReadMethods {
  // 读：不存在 / 软删 / 跨租户 → chapter.not_found；列章节先校验 project 属租户（跨租户 404 而非空列表）。
  getChapter(ctx: TenantContext, chapterId: ChapterId): Promise<ChapterRecord>;
  // include_content=true 专用：短 PG 事务取权威 git_ref/repo/path，事务外读 Gitea；无当前版本按 version_not_found。
  getChapterWithContent(ctx: TenantContext, chapterId: ChapterId): Promise<ChapterWithContent>;
  listChapters(
    ctx: TenantContext,
    projectId: ProjectId,
    query: ChapterListQuery
  ): Promise<Page<ChapterRecord>>;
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
  // publish 结果 → ChapterVersionResource 快照（边界注入；幂等重放与首次响应用同一份映射，core 不 import wire DTO）。
  readonly toChapterVersionSnapshot: (result: ChapterPublishResult) => unknown;
  // 三类章节乐观锁冲突 → JSON-safe current（API 边界注入经 Zod 校验的 wire mapper）。
  readonly toChapterConflictCurrent: ChapterConflictCurrentMapper;
}

export function createChapterService(deps: Readonly<ChapterServiceDeps>): ChapterService {
  // ChapterServiceDeps 是子模块窄 deps（ChapterWriteDeps / ChapterVersionReadDeps）的结构超集，直接传入。
  // 写链三操作是独立函数（createChapterOp / publishChapter / revertChapter），在此绑定 deps 组合进门面；
  // 版本读三方法由工厂返回后展开。
  const versionRead = createChapterVersionReadMethods(deps);
  return {
    createChapter: (ctx, requestContext, command, opts) =>
      createChapterOp(deps, ctx, requestContext, command, opts),
    publish: (ctx, requestContext, command, opts) => publishChapter(deps, ctx, requestContext, command, opts),
    revert: (ctx, requestContext, command, opts) => revertChapter(deps, ctx, requestContext, command, opts),
    ...versionRead,

    getChapter(ctx, chapterId) {
      return deps.withTenantTransaction(ctx, async (tx) => {
        const chapter = await requireVisibleChapter(tx, chapterId);
        // 项目软删 / 不存在时章节同样不可见；统一返回 chapter.not_found，不外露归属项目状态（#66）。
        await requireOwningProject(tx, chapter.projectId, chapterId);
        return chapter;
      });
    },

    async getChapterWithContent(ctx, chapterId) {
      const read = await deps.withTenantTransaction(ctx, async (tx) => {
        const chapter = await requireVisibleChapter(tx, chapterId);
        const project = await requireOwningProject(tx, chapter.projectId, chapterId);
        if (chapter.gitRef === null) {
          throw new DomainError("gitea.version_not_found", {
            params: { chapter_id: chapterId, sha: null }
          });
        }
        return {
          chapter,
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
      return { chapter: read.chapter, content: file.content };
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
