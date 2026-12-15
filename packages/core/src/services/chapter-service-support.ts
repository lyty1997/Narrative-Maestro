/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：定义章节服务拆分模块共用的依赖、输入与辅助类型。
 */

/**
 * ChapterService 写/读两条链共享的内部支撑（#41 从单体 chapter-service.ts 抽出）。
 *
 * 只放「两条链都要用、且无副作用或副作用语义单一」的模块级件：路径/作者拼装、状态机迁移、
 * 可见性守卫（not_found 语义单源）、Gitea 读错误包装、以及 publish/revert 共用的「提交并度量变化」。
 * 不放任何操作特有的编排（那在 chapter-version-write.ts / chapter-version-read.ts）。
 */
import { ALLOWED_CHAPTER_TRANSITIONS } from "@narrative-maestro/shared";
import type { ChapterStatus, FrozenReviewBasisV1 } from "@narrative-maestro/shared";

import type { ChapterId, ProjectId, RequestContext, TenantContext } from "../context.ts";
import type { TenantDb } from "../db/transaction.ts";
import type { ChapterRecord, ChapterVersionRecord, ProjectRecord } from "../domain/records.ts";
import { DomainError } from "../errors.ts";
import type { CommitAuthor, CommitFileResult, GitContentStore } from "./git-content-store.ts";

// publish 目标分支（M1 仅 main，git-governance §2）。
export const PUBLISH_BRANCH = "main";

// listVersions 首次取 message 时多拉几条，容忍未登记 commit 挤占历史窗口；未命中的版本另按 SHA 补查（§5.1-2）。
export const VERSION_MESSAGE_FETCH_BUFFER = 10;

// publish / revert 的 domain 结果（两者出参同形 → 共用同一份 toChapterVersionSnapshot 注入）：
// 章节主行 + 新版本行 + commit message。commit message 不入 chapter_versions（D5：那是 git commit 信息，
// 与 note「版本备注」正交），但 ChapterVersionResource.message 需要它 → 随结果带出，由 toChapterVersionSnapshot
// 拼成 wire 资源。名称沿用 P3 的 ChapterPublishResult（已 ship + 被 mapper/tests 引用），revert 复用不改名以免无谓 churn。
export interface ChapterPublishResult {
  chapter: ChapterRecord;
  version: ChapterVersionRecord;
  commitMessage: string;
}

// publish/revert 外部副作用钩子产出的共同字段（§4.1）：commit SHA + 幂等判据 + 写事件所需的派生量，透传给 tx2。
// RevertEffect 在此基础上加 fromGitRef（见 chapter-version-write.ts）。runVersionWrite 的 tx2 骨架只依赖这些共同字段。
export interface VersionEffect extends CommitMeasure {
  contentHash: string; // sha256(正文)，写进 chapter.published / chapter.reverted 事件
  projectId: ProjectId; // insertVersion / event append 需要（从钩子读到的章节带出，免 tx2 再读）
  reviewBasis: FrozenReviewBasisV1 | null;
}

// D8 / data-model §3：章节文件路径 chapters/v{vol:02d}/ch{num:03d}.md。当前 M1 只创建且只对外可达项目的
// 真实默认 1 号卷，故卷段固定 v01；以后开放 Volume 创建 / 拆卷 API 时，本函数须接收 service 从 VolumeRepository
// 解析出的 volume_number，不能拿 UUID 猜卷号。
// 按 chapter_number 拼路径是安全的：该号全局唯一且**永不复用**（chapters_tenant_project_number_idx 全量唯一索引、
// 含软删行，code review #2）——软删后同号不可再建，故路径不会与旧章节的历史正文串台。
export function buildChapterFilePath(chapterNumber: number): string {
  return `chapters/v01/ch${String(chapterNumber).padStart(3, "0")}.md`;
}

// git-governance §2：author = 用户显示名 + 内部邮箱 <user_id@nm.local>。显示名缺省（未注入 / null / 空）回退 userId，保证非空。
export function buildCommitAuthor(ctx: TenantContext): CommitAuthor {
  const name =
    ctx.userName !== undefined && ctx.userName !== null && ctx.userName.length > 0
      ? ctx.userName
      : ctx.userId;
  return { name, email: `${ctx.userId}@nm.local` };
}

// 章节状态机迁移合法性（真相源 ALLOWED_CHAPTER_TRANSITIONS）。先赋给 readonly ChapterStatus[] 再 includes——
// 避免 as const 元组把 includes 实参收窄到具体字面量（无 as 断言，符合编码规范）。
export function chapterTransitionAllowed(from: ChapterStatus, to: ChapterStatus): boolean {
  const allowed: readonly ChapterStatus[] = ALLOWED_CHAPTER_TRANSITIONS[from];
  return allowed.includes(to);
}

// submit_for_review → USER_REVIEW/APPROVED → REVIEWING（§7 / 状态机表）。publish 与 revert 两条写链共用：
// 提到模块级，使「无变化短路」「正常写入」「revert」三处迁移逻辑单源（否则任一分支漏迁移会静默丢审核流，review P1）。
// 入参 chapter = 该分支拿到的章节现状：其 revision 即 updateChapterStatus 乐观锁
//（publish 正常路径 publishGitRef 已 +1；publish 短路 / revert 短路用未自增的现状 revision；revert 正常路径 revertGitRef 已 +1）。
export async function applySubmitForReview(args: {
  readonly tx: TenantDb;
  readonly ctx: TenantContext;
  readonly requestContext: RequestContext;
  readonly chapter: ChapterRecord;
  readonly submitForReview: boolean;
  readonly streamId: string;
  readonly projectId: ProjectId;
}): Promise<ChapterRecord> {
  const { tx, ctx, requestContext, chapter, submitForReview, projectId } = args;
  if (!submitForReview) return chapter;
  const fromStatus = chapter.status;
  if (!chapterTransitionAllowed(fromStatus, "REVIEWING")) {
    throw new DomainError("chapter.invalid_transition", {
      params: { from_status: fromStatus, to_status: "REVIEWING" }
    });
  }
  const transitioned = await tx.chapters.updateChapterStatus({
    chapterId: chapter.id,
    fromStatus,
    toStatus: "REVIEWING",
    expectedRevision: chapter.revision
  });
  if (transitioned === null) {
    // 同事务内刚拿到的现状，理论不可达；保守按非法迁移拒。
    throw new DomainError("chapter.invalid_transition", {
      params: { from_status: fromStatus, to_status: "REVIEWING" }
    });
  }
  await tx.eventStore.append({
    tenantId: ctx.tenantId,
    projectId,
    kind: "chapter.status_changed",
    streamId: args.streamId,
    actorType: "user",
    actorId: ctx.userId,
    entityRef: { kind: "chapter", id: chapter.id },
    payload: { from_status: fromStatus, to_status: "REVIEWING" },
    traceId: requestContext.traceId
  });
  return transitioned;
}

// Gitea 读调用统一错误包装：端口在网络/5xx 抛裸 Error → 翻成 gitea.unavailable(503)；
// 返回值原样透传（含 null，由调用方区分「不存在」与「不可用」）。DomainError 直接冒泡（不二次包装）。
export async function callGitea<T>(label: string, fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    if (err instanceof DomainError) throw err;
    throw new DomainError("gitea.unavailable", { message: label, cause: err });
  }
}

// ── 章节 / 项目可见性守卫（统一 not_found 语义，code review #13）─────────────────────────────
// findChapterById / findProjectById 都不过滤 deleted_at：仅「存在且未软删」算可见，其余（不存在 / 跨租户
// RLS 不可见 / 已软删）一律按 not_found。把这条规则 + 非空收窄抽成单源，替换原先散落各读路径的
// `if (x?.deletedAt !== null) throw not_found` 复制——少写一处守卫就会把软删 / 越权数据漏出去。

// 取「存在且未软删」的章节，否则 chapter.not_found。返回已收窄的非空 ChapterRecord。
export async function requireVisibleChapter(tx: TenantDb, chapterId: ChapterId): Promise<ChapterRecord> {
  const chapter = await tx.chapters.findChapterById(chapterId);
  if (chapter?.deletedAt === null) return chapter;
  throw new DomainError("chapter.not_found", { params: { chapter_id: chapterId } });
}

// 取章节归属项目（须可见），否则按 chapter.not_found 对外——项目软删 / 不存在时章节不可操作，对调用方
// 统一表现为「章节不存在」（不外露项目状态）。返回 project 供取 git_repo_path 等。
export async function requireOwningProject(
  tx: TenantDb,
  projectId: ProjectId,
  chapterId: ChapterId,
  lock?: "share"
): Promise<ProjectRecord> {
  const project =
    lock === "share"
      ? await tx.projects.lockActiveProjectById(projectId, lock)
      : await tx.projects.findProjectById(projectId);
  if (project?.deletedAt === null) return project;
  throw new DomainError("chapter.not_found", { params: { chapter_id: chapterId } });
}

// publish/revert 外部副作用钩子共用的「幂等提交 + 度量变化」（#41 抽出两处逐字重复的 commit 尾段）：
// 在审版本只允许只读复用，普通版本的提交仍可按 content_hash 自愈（§3.3）。
export interface CommitMeasure {
  readonly sha: string; // 始终指向本章节文件的 commit（新 commit 或复用 last_commit_sha）
  readonly versionAction: "created" | "reused" | "reuse_reviewing_version";
  readonly changeSize: number | null; // reused → null（见下方注释）
}

export async function commitAndMeasureChange(
  store: GitContentStore,
  args: {
    readonly chapter: Pick<ChapterRecord, "id" | "status" | "gitRef">;
    readonly gitRepoPath: string;
    readonly filePath: string;
    readonly content: string; // 要提交的正文，同时是 change_size 的分子（publish=草稿正文，revert=目标版本正文）
    readonly contentHash: string;
    readonly message: string;
    readonly author: CommitAuthor;
    readonly failureMessage: string; // gitea.unavailable 的 log message（publish/revert 各自措辞）
  }
): Promise<CommitMeasure> {
  let commit: CommitFileResult;
  try {
    if (args.chapter.status === "REVIEWING") {
      // 在审请求绑定主 revision / git ref。只读证明目标是同一版本，避免检查后再 commitFile 的竞争窗口。
      const head = await store.getFile(args.gitRepoPath, args.filePath, PUBLISH_BRANCH);
      if (head?.lastCommitSha !== args.chapter.gitRef || head.content !== args.content) {
        throw new DomainError("chapter.edit_not_allowed", {
          params: { chapter_id: args.chapter.id, status: args.chapter.status }
        });
      }
      return { sha: head.lastCommitSha, versionAction: "reuse_reviewing_version", changeSize: null };
    }
    commit = await store.commitFile({
      gitRepoPath: args.gitRepoPath,
      filePath: args.filePath,
      content: args.content,
      contentHash: args.contentHash,
      message: args.message,
      author: args.author
    });
  } catch (err) {
    if (err instanceof DomainError) throw err;
    throw new DomainError("gitea.unavailable", {
      idempotencyFinal: false, // retryable：副作用「可能已发生」，同 key 重试 content_hash 自愈（§3.3）
      message: args.failureMessage,
      cause: err
    });
  }
  // change_size = 新正文长度 − commit 前 HEAD 正文长度。HEAD 长度由 commitFile 内部那次 getFile 顺带带出
  // （previousContentLength，首发=null → 减 0），钩子不再单独读一次 HEAD——单次读既作 content_hash 幂等判据、
  // 又算 delta，消除双读 +「changeSize 与 reused 判定基于两次不同快照」的不一致（code review #9 / #10）。
  const changeSize = args.content.length - (commit.previousContentLength ?? 0);
  return {
    sha: commit.sha,
    versionAction: commit.reused ? "reused" : "created",
    // reused（content_hash 命中：无变化 / §3.5-③ 自愈复用）时 commit 前 HEAD 已等于新正文 →
    // previousContentLength == 新正文长度、changeSize 退化为 0，不反映真实 delta、会谎报「无变化」。
    // 真实 delta 在崩溃 commit 落地后已无法从 HEAD 复原，故诚实记 null（未知，code review #3），而非误导性的 0。
    changeSize: commit.reused ? null : changeSize
  };
}
