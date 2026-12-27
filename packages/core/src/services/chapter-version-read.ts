/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：实现章节版本读取流程及其业务不变量。
 */

/**
 * 章节版本读链（A.11-P4 / §5）：listVersions / getVersion / diffVersions（#41 从 chapter-service.ts 抽出）。
 *
 * 三者同一形状：先在短租户事务里校验章节属租户（chapter.not_found）+ 取建仓路径/文件定位（+ 版本行），
 * 再在 PG 事务**外**调 Gitea 组装正文/message/diff。PG 行是分页与版本存在性的权威，Gitea 只补正文与 commit message（D5）。
 */
import type { ChapterId, Page, PageQuery, TenantContext } from "../context.ts";
import type { WithTenantTransaction } from "../db/transaction.ts";
import type { ChapterVersionRecord } from "../domain/records.ts";
import { DomainError } from "../errors.ts";
import { computeUnifiedDiff } from "./chapter-diff.ts";
import type { GitContentStore, GitRequestOptions } from "./git-content-store.ts";
import type { GitHistoryReader } from "./git-history-reader.ts";
import {
  callGitea,
  PUBLISH_BRANCH,
  requireOwningProject,
  requireVisibleChapter,
  VERSION_MESSAGE_FETCH_BUFFER
} from "./chapter-service-support.ts";

// ── 版本读 domain 结果（A.11-P4 / §5）：PG 行权威 + Gitea 取的 message/正文，apps/api 边界映射成 wire DTO ──

// listVersions 列表项：PG 版本行（source/author/sha/created_at 权威）+ 该 commit 的 message（Gitea 取，D5）。
export interface ChapterVersionListItem {
  version: ChapterVersionRecord;
  commitMessage: string; // Gitea commit message；按 SHA 补查仍未命中时回退空串（§5.1-2）。
}

// getVersion 结果：版本元数据（PG 行）+ 正文（Gitea getFile by sha）+ message。
export interface ChapterVersionContent {
  version: ChapterVersionRecord;
  content: string;
  commitMessage: string;
}

// diffVersions 结果：两版 diff（含 chapterId 便于 mapper 1:1 映射 ChapterDiffResource）。
export interface ChapterVersionDiff {
  chapterId: ChapterId;
  baseSha: string;
  headSha: string;
  diffUnified: string;
  addedLines: number;
  removedLines: number;
  truncated: boolean;
}

// 版本读链依赖（facade 的 ChapterServiceDeps 是其超集，结构兼容直接传入）。
export interface ChapterVersionReadDeps {
  readonly withTenantTransaction: WithTenantTransaction;
  // 章节正文读端口（getFile by sha）。
  readonly gitContentStore: GitContentStore;
  // commit 历史读端口（listVersions/getVersion 取 commit message 用）。
  readonly gitHistoryReader: GitHistoryReader;
}

// 版本读方法组（facade 的 ChapterService 继承本接口 → 保证签名不漂移）。
export interface ChapterVersionReadMethods {
  // 版本读（A.11-P4 / §5）：均先校验章节属租户（chapter.not_found），再在 PG 事务外调 Gitea 组装。
  // 列表：PG keyset 分页（权威）+ Gitea 拼 message；Gitea 不可用 → gitea.unavailable。空页不调 Gitea。
  listVersions(
    ctx: TenantContext,
    chapterId: ChapterId,
    query: PageQuery
  ): Promise<Page<ChapterVersionListItem>>;
  // 单版本正文：PG findByGitRef 取元数据 + Gitea getFile 取正文 + listCommits 取 message。
  // 版本未登记 / Gitea 取不到正文 → gitea.version_not_found；网络/5xx → gitea.unavailable。
  getVersion(
    ctx: TenantContext,
    chapterId: ChapterId,
    sha: string,
    options?: Readonly<GitRequestOptions>
  ): Promise<ChapterVersionContent>;
  // 两版 diff：取两版正文在 TS 端算 unified（D11）；任一 sha 不存在 → gitea.version_not_found。
  diffVersions(
    ctx: TenantContext,
    chapterId: ChapterId,
    baseSha: string,
    headSha: string
  ): Promise<ChapterVersionDiff>;
}

const VERSION_MESSAGE_LOOKUP_CONCURRENCY = 4;

export function createChapterVersionReadMethods(
  deps: Readonly<ChapterVersionReadDeps>
): ChapterVersionReadMethods {
  return {
    async listVersions(ctx, chapterId, query) {
      // ① 短租户事务：校验章节属租户（not_found）+ 取建仓路径/文件定位 + PG 版本分页（分页权威，§5.1-2）。
      const read = await deps.withTenantTransaction(ctx, async (tx) => {
        const chapter = await requireVisibleChapter(tx, chapterId);
        // 项目软删 / 不存在 → 章节版本不可读（按 not_found 统一对外，见 requireOwningProject）。
        const project = await requireOwningProject(tx, chapter.projectId, chapterId);
        const page = await tx.chapterVersions.listVersions(chapterId, query);
        return { page, gitRepoPath: project.gitRepoPath, filePath: chapter.filePath };
      });
      // ② 空页不调 Gitea（无版本 → 无 message 可取，避免无谓的 gitea.unavailable 噪声）。
      if (read.page.items.length === 0) {
        return { items: [], nextCursor: read.page.nextCursor };
      }
      // ③ 事务外以页首 SHA 为历史锚点；同毫秒排序或孤儿可能让其他版本落在历史窗口外。
      const filePath = read.filePath;
      // items 非空（②已判），?. ?? 仅为 noUncheckedIndexedAccess 类型收窄；回退值实际不可达。
      const firstSha = read.page.items[0]?.gitRef ?? PUBLISH_BRANCH;
      const commits = await callGitea("listVersions commits", () =>
        deps.gitHistoryReader.listCommits(read.gitRepoPath, filePath, {
          ref: firstSha,
          limit: read.page.items.length + VERSION_MESSAGE_FETCH_BUFFER
        })
      );
      const messageBySha = new Map(commits.map((commit) => [commit.sha, commit.message]));
      const missing = [...new Set(read.page.items.map((version) => version.gitRef))].filter(
        (sha) => !messageBySha.has(sha)
      );
      for (let index = 0; index < missing.length; index += VERSION_MESSAGE_LOOKUP_CONCURRENCY) {
        const batch = missing.slice(index, index + VERSION_MESSAGE_LOOKUP_CONCURRENCY);
        // 一批内即使有请求失败也先等待其余请求结算，避免响应结束后遗留后台 I/O。
        const results = await Promise.allSettled(
          batch.map((sha) =>
            callGitea("listVersions message lookup", () =>
              deps.gitHistoryReader.listCommits(read.gitRepoPath, filePath, { ref: sha, limit: 1 })
            )
          )
        );
        for (const [offset, result] of results.entries()) {
          if (result.status === "rejected") {
            const error: unknown = result.reason;
            throw error;
          }
          const sha = batch[offset];
          if (sha === undefined) throw new Error("版本消息补查结果缺少对应 SHA");
          const exact = result.value.find((commit) => commit.sha === sha);
          if (exact !== undefined) messageBySha.set(sha, exact.message);
        }
      }
      const items = read.page.items.map((version) => ({
        version,
        // 不存在或不匹配的 ref 保留既有空串回退，不把其他 commit 的消息归给本版本。
        commitMessage: messageBySha.get(version.gitRef) ?? ""
      }));
      return { items, nextCursor: read.page.nextCursor };
    },

    async getVersion(ctx, chapterId, sha, options) {
      options?.executionSignal?.throwIfAborted();
      // ① 短租户事务：校验章节 + 取版本行（未登记 → version_not_found）+ 建仓路径/文件定位。
      const read = await deps.withTenantTransaction(ctx, async (tx) => {
        const chapter = await requireVisibleChapter(tx, chapterId);
        const version = await tx.chapterVersions.findByGitRef(chapterId, sha);
        if (version === null) {
          // 该 sha 不是本章节已登记版本 → 版本不存在（对齐 §5 / 契约错误面 gitea.version_not_found）。
          throw new DomainError("gitea.version_not_found", { params: { chapter_id: chapterId, sha } });
        }
        const project = await requireOwningProject(tx, chapter.projectId, chapterId);
        return { version, gitRepoPath: project.gitRepoPath, filePath: chapter.filePath };
      });
      // ② 事务外并发取正文与 message，缩短版本读延迟。用 allSettled 等两路安全收口后显式裁决，保留串行时代
      // 的错误优先级：正文请求失败 > 正文 404(version_not_found) > message 请求失败；尤其正文 404 与 message
      // 失败同时发生时，不能被后者覆盖成 gitea.unavailable。
      const filePath = read.filePath;
      options?.executionSignal?.throwIfAborted();
      const [fileResult, commitsResult] = await Promise.allSettled([
        callGitea("getVersion getFile", () =>
          deps.gitContentStore.getFile(read.gitRepoPath, filePath, sha, options)
        ),
        callGitea("getVersion listCommits", () =>
          deps.gitHistoryReader.listCommits(read.gitRepoPath, filePath, { ref: sha, limit: 1 }, options)
        )
      ]);
      options?.executionSignal?.throwIfAborted();
      if (fileResult.status === "rejected") {
        const error: unknown = fileResult.reason;
        throw error;
      }
      const file = fileResult.value;
      if (file === null) {
        // PG 有版本行但 Gitea 取不到正文（commit GC / ref 失效）→ 版本不存在。
        throw new DomainError("gitea.version_not_found", { params: { chapter_id: chapterId, sha } });
      }
      if (commitsResult.status === "rejected") {
        const error: unknown = commitsResult.reason;
        throw error;
      }
      // ③ message 查询成功但未命中时回退空串（极罕见，正文已拿到不致命）。
      const commits = commitsResult.value;
      return { version: read.version, content: file.content, commitMessage: commits[0]?.message ?? "" };
    },

    async diffVersions(ctx, chapterId, baseSha, headSha) {
      // ① 短租户事务：校验章节属租户 + 取建仓路径/文件定位（diff 不要求 sha 已登记，按 Gitea 是否有正文判定）。
      const read = await deps.withTenantTransaction(ctx, async (tx) => {
        const chapter = await requireVisibleChapter(tx, chapterId);
        const project = await requireOwningProject(tx, chapter.projectId, chapterId);
        return { gitRepoPath: project.gitRepoPath, filePath: chapter.filePath };
      });
      // ② 事务外并行取两版正文。任一 null（404）→ version_not_found；任一抛错 → unavailable（Promise.all 短路）。
      const filePath = read.filePath;
      const [baseFile, headFile] = await callGitea("diffVersions getFile", () =>
        Promise.all([
          deps.gitContentStore.getFile(read.gitRepoPath, filePath, baseSha),
          deps.gitContentStore.getFile(read.gitRepoPath, filePath, headSha)
        ])
      );
      if (baseFile === null) {
        throw new DomainError("gitea.version_not_found", {
          params: { chapter_id: chapterId, sha: baseSha }
        });
      }
      if (headFile === null) {
        throw new DomainError("gitea.version_not_found", {
          params: { chapter_id: chapterId, sha: headSha }
        });
      }
      // ③ TS 端算 unified diff（D11）：标签用两版 sha 便于排障；增删行取截断前全量。
      const diff = computeUnifiedDiff(baseFile.content, headFile.content, baseSha, headSha);
      return {
        chapterId,
        baseSha,
        headSha,
        diffUnified: diff.diffUnified,
        addedLines: diff.addedLines,
        removedLines: diff.removedLines,
        truncated: diff.truncated
      };
    }
  };
}
