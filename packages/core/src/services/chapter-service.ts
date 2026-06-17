/**
 * ChapterService facade（§8.2 / §8.3 / §8.5）的工厂实现。
 *
 * 分层同 ProjectService：入参/出参 domain，wire 映射在 apps/api 边界。
 * createChapter 走 withIdempotentUnitOfWork（§7.2）；getChapter / listChapters 读；
 * publish（A.11-P3 / §8.3）走 UoW + 外部副作用钩子：钩子内读草稿 + 预校验三锁 + Gitea commitFile（content_hash 幂等），
 * tx2 内原子写 publishGitRef + chapter_versions + chapter.published（+ submit_for_review 时迁 REVIEWING）。
 * 跨存储一致性模型见 chapter-publish-spec §3.5（常见冲突 commit 前拒、崩溃同 key 自愈、真并发 final 冲突 + 对账）。
 */
import { ALLOWED_CHAPTER_TRANSITIONS, createUuidV7 } from "@narrative-maestro/shared";
import type { ChapterStatus } from "@narrative-maestro/shared";

import type {
  ChapterId,
  CommandContext,
  Page,
  PageQuery,
  ProjectId,
  RequestContext,
  TenantContext
} from "../context.ts";
import type {
  IdempotentOutcome,
  WithIdempotentUnitOfWork,
  WithTenantTransaction
} from "../db/transaction.ts";
import type { CreateChapterCommand, PublishChapterCommand } from "../domain/commands.ts";
import type { ChapterRecord, ChapterVersionRecord } from "../domain/records.ts";
import { DomainError } from "../errors.ts";
import { RepositoryConflictError } from "../repositories/pg/errors.ts";
import { computeUnifiedDiff } from "./chapter-diff.ts";
import { sha256Hex } from "./content-hash.ts";
import type { CommitAuthor, GitContentStore } from "./git-content-store.ts";
import type { GitHistoryReader } from "./git-history-reader.ts";
import { computeRequestHash } from "./request-hash.ts";

// publish 目标分支（M1 仅 main，git-governance §2）。
const PUBLISH_BRANCH = "main";

// publish 的 domain 结果：章节主行 + 新版本行 + commit message。
// commit message 不入 chapter_versions（D5：那是 git commit 信息，与 note「版本备注」正交），但
// ChapterVersionResource.message 需要它 → 随结果带出，由 toChapterVersionSnapshot 拼成 wire 资源。
export interface ChapterPublishResult {
  chapter: ChapterRecord;
  version: ChapterVersionRecord;
  commitMessage: string;
}

// ── 版本读 domain 结果（A.11-P4 / §5）：PG 行权威 + Gitea 取的 message/正文，apps/api 边界映射成 wire DTO ──

// listVersions 列表项：PG 版本行（source/author/sha/created_at 权威）+ 该 commit 的 message（Gitea 取，D5）。
export interface ChapterVersionListItem {
  version: ChapterVersionRecord;
  commitMessage: string; // Gitea commit message；映射窗口外的孤儿（M1≈0）回退空串（§5.1-2）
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

// 外部副作用钩子（§4.1）产出：commit SHA + 幂等判据 + 写事件所需的派生量，透传给 tx2。
interface PublishEffect {
  sha: string; // 始终指向本章节文件的 commit（新 commit 或复用的 last_commit_sha，D12）
  reused: boolean; // true = content_hash 命中、未新建 commit（无变化 / 自愈复用）
  contentHash: string; // sha256(正文)，写进 chapter.published 事件
  changeSize: number; // 正文长度 − HEAD 正文长度（首发 = 正文长度）
  projectId: ProjectId; // insertVersion / event append 需要（从钩子读到的章节带出，免 tx2 再读）
}

export interface ChapterService {
  // 创建章节：校验 project 属租户 → UoW 内写 chapters + append chapter.created；返回 IdempotentOutcome。
  createChapter(
    ctx: TenantContext,
    requestContext: RequestContext,
    command: CreateChapterCommand,
    opts: CommandContext
  ): Promise<IdempotentOutcome<ChapterRecord>>;
  // 读：不存在 / 软删 / 跨租户 → chapter.not_found；列章节先校验 project 属租户（跨租户 404 而非空列表）。
  getChapter(ctx: TenantContext, chapterId: ChapterId): Promise<ChapterRecord>;
  listChapters(ctx: TenantContext, projectId: ProjectId, query: PageQuery): Promise<Page<ChapterRecord>>;
  // 发布：把 L2 草稿提交为正式版本（A.11 §4）。钩子内 Gitea commit + 预校验三锁，tx2 原子写
  // publishGitRef + chapter_versions + chapter.published（+ submit_for_review 时迁 REVIEWING）。
  // 统一走 IdempotentOutcome（D2）：成功一律 201（新版本 / 无变化收口 / 重放），快照 = ChapterVersionResource。
  publish(
    ctx: TenantContext,
    requestContext: RequestContext,
    command: PublishChapterCommand,
    opts: CommandContext
  ): Promise<IdempotentOutcome<ChapterPublishResult>>;
  // 版本读（A.11-P4 / §5）：均先校验章节属租户（chapter.not_found），再在 PG 事务外调 Gitea 组装。
  // 列表：PG keyset 分页（权威）+ Gitea 拼 message；Gitea 不可用 → gitea.unavailable。空页不调 Gitea。
  listVersions(
    ctx: TenantContext,
    chapterId: ChapterId,
    query: PageQuery
  ): Promise<Page<ChapterVersionListItem>>;
  // 单版本正文：PG findByGitRef 取元数据 + Gitea getFile 取正文 + listCommits 取 message。
  // 版本未登记 / Gitea 取不到正文 → gitea.version_not_found；网络/5xx → gitea.unavailable。
  getVersion(ctx: TenantContext, chapterId: ChapterId, sha: string): Promise<ChapterVersionContent>;
  // 两版 diff：取两版正文在 TS 端算 unified（D11）；任一 sha 不存在 → gitea.version_not_found。
  diffVersions(
    ctx: TenantContext,
    chapterId: ChapterId,
    baseSha: string,
    headSha: string
  ): Promise<ChapterVersionDiff>;
}

export interface ChapterServiceDeps {
  readonly withTenantTransaction: WithTenantTransaction;
  readonly withIdempotentUnitOfWork: WithIdempotentUnitOfWork;
  // 章节正文读/幂等提交端口（A.11-P2）：publish 钩子注入真 GiteaClient（同实例亦实现 GitRepoProvisioner）。
  readonly gitContentStore: GitContentStore;
  // commit 历史读端口（A.11-P4）：listVersions/getVersion 取 commit message 用（同实例 GiteaClient）。
  readonly gitHistoryReader: GitHistoryReader;
  // domain ChapterRecord → JSON-safe 资源快照（A.08 路由注入真实 wire mapper；core 不 import wire DTO）。
  readonly toChapterSnapshot: (chapter: ChapterRecord) => unknown;
  // publish 结果 → ChapterVersionResource 快照（边界注入；幂等重放与首次响应用同一份映射，core 不 import wire DTO）。
  readonly toChapterVersionSnapshot: (result: ChapterPublishResult) => unknown;
}

// ── publish 纯辅助（模块级，无副作用）────────────────────────────────────────

// D8 / data-model §3：章节文件路径 chapters/v{vol:02d}/ch{num:03d}.md。M1 volumes 表未建、chapters.volume_id 恒 null，
// 故卷段固定 v01（volumeId 是 UUID 非卷号，无法据它推编号）；volumes 落地后再据 volume_number 映射。
function buildChapterFilePath(chapterNumber: number): string {
  return `chapters/v01/ch${String(chapterNumber).padStart(3, "0")}.md`;
}

// git-governance §2：author = 用户显示名 + 内部邮箱 <user_id@nm.local>。显示名缺省（未注入 / null / 空）回退 userId，保证非空。
function buildCommitAuthor(ctx: TenantContext): CommitAuthor {
  const name =
    ctx.userName !== undefined && ctx.userName !== null && ctx.userName.length > 0
      ? ctx.userName
      : ctx.userId;
  return { name, email: `${ctx.userId}@nm.local` };
}

// 三锁失配 → 对应 409 DomainError(final)；全中返 null。优先级：主行 revision > base git_ref > draft_revision。
// 既用于钩子内预校验（commit 前拒、无孤儿），也用于 tx2 publishGitRef 返 null 时再读现状定错误码（§3.5-④）。
function classifyPublishConflict(
  command: Readonly<PublishChapterCommand>,
  chapter: Readonly<ChapterRecord>
): DomainError | null {
  if (chapter.revision !== command.chapterRevision) {
    return new DomainError("chapter.revision_conflict", { params: { chapter_id: command.chapterId } });
  }
  if (chapter.gitRef !== command.baseGitRef) {
    return new DomainError("chapter.git_ref_conflict", { params: { chapter_id: command.chapterId } });
  }
  if (chapter.draftRevision !== command.draftRevision) {
    return new DomainError("chapter.draft_revision_conflict", {
      params: { chapter_id: command.chapterId }
    });
  }
  return null;
}

// 章节状态机迁移合法性（真相源 ALLOWED_CHAPTER_TRANSITIONS）。先赋给 readonly ChapterStatus[] 再 includes——
// 避免 as const 元组把 includes 实参收窄到具体字面量（无 as 断言，符合编码规范）。
function chapterTransitionAllowed(from: ChapterStatus, to: ChapterStatus): boolean {
  const allowed: readonly ChapterStatus[] = ALLOWED_CHAPTER_TRANSITIONS[from];
  return allowed.includes(to);
}

// listVersions 取 message 时 Gitea commit 拉取的孤儿缓冲（§5.1-2）：以本页最新 sha 为起点多拉几条，
// 容忍 §3.5-④ 残留的未登记孤儿 commit（M1≈0）夹在本页 sha 之间挤占窗口。落映射窗口外的 sha → message 回退空串。
const VERSION_MESSAGE_FETCH_BUFFER = 10;

// Gitea 读调用统一错误包装：端口在网络/5xx 抛裸 Error → 翻成 gitea.unavailable(503)；
// 返回值原样透传（含 null，由调用方区分「不存在」与「不可用」）。DomainError 直接冒泡（不二次包装）。
async function callGitea<T>(label: string, fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    if (err instanceof DomainError) throw err;
    throw new DomainError("gitea.unavailable", { message: label, cause: err });
  }
}

export function createChapterService(deps: Readonly<ChapterServiceDeps>): ChapterService {
  return {
    createChapter(ctx, requestContext, command, opts) {
      const chapterId = createUuidV7();
      const requestHash = computeRequestHash(opts.operationType, command);
      return deps.withIdempotentUnitOfWork(
        ctx,
        {
          operationType: opts.operationType,
          idempotencyKey: opts.idempotencyKey,
          requestHash,
          successStatus: 201,
          resourceType: "chapter",
          resourceId: chapterId,
          toSnapshot: deps.toChapterSnapshot
        },
        async (tx) => {
          // 校验父项目属当前 tenant（RLS + service 双保险）：不存在 / 软删 / 跨租户 RLS 返 null → project.not_found。
          const project = await tx.projects.findProjectById(command.projectId);
          if (project?.deletedAt !== null) {
            throw new DomainError("project.not_found", { params: { project_id: command.projectId } });
          }
          let chapter: ChapterRecord;
          try {
            chapter = await tx.chapters.insertChapter({
              id: chapterId,
              tenantId: ctx.tenantId,
              projectId: command.projectId,
              volumeId: command.volumeId ?? null,
              chapterNumber: command.chapterNumber,
              title: command.title
            });
          } catch (err) {
            // 章节号唯一冲突（repo 稳定码）→ domain 终态错误（final）：同 key+hash 重放原 409。
            if (err instanceof RepositoryConflictError && err.code === "chapter.number_conflict") {
              throw new DomainError("chapter.number_conflict", {
                params: { chapter_number: command.chapterNumber }
              });
            }
            throw err;
          }
          await tx.eventStore.append({
            tenantId: ctx.tenantId,
            projectId: command.projectId,
            kind: "chapter.created",
            actorType: "user",
            actorId: ctx.userId,
            entityRef: { kind: "chapter", id: chapterId },
            payload: { title: command.title, chapter_number: command.chapterNumber },
            traceId: requestContext.traceId
          });
          return chapter;
        }
      );
    },

    getChapter(ctx, chapterId) {
      return deps.withTenantTransaction(ctx, async (tx) => {
        const chapter = await tx.chapters.findChapterById(chapterId);
        // findChapterById 不过滤 deleted_at：仅「存在且未软删」可见，其余按 not_found。
        if (chapter?.deletedAt === null) {
          return chapter;
        }
        throw new DomainError("chapter.not_found", { params: { chapter_id: chapterId } });
      });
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

    publish(ctx, requestContext, command, opts) {
      // 版本行主键事务外预生成（resourceId 审计/索引用）。无变化短路返回的是既有版本（id≠versionId），
      // 但 resourceId 仅审计，replay 以 response_body 快照为准，不受影响。
      const versionId = createUuidV7();
      const requestHash = computeRequestHash(opts.operationType, command);
      return deps.withIdempotentUnitOfWork<ChapterPublishResult, PublishEffect>(
        ctx,
        {
          operationType: opts.operationType,
          idempotencyKey: opts.idempotencyKey,
          requestHash,
          // publish 成功统一 201（新版本 / 无变化收口 / 重放），见 chapter-publish-spec §4.3 / review #2。
          successStatus: 201,
          resourceType: "chapter_version",
          resourceId: versionId,
          toSnapshot: deps.toChapterVersionSnapshot,
          // ── 外部副作用钩子（P1 §3.2）：tx1 提交后、tx2 前——读草稿 + 预校验三锁 + commitFile ──
          externalEffect: async (effectCtx) => {
            // ① 读 + 预校验（只读短事务，§4.1 step1）：stale 客户端在此被 final 拒，commit 前拒、无 Gitea 孤儿。
            const read = await deps.withTenantTransaction(effectCtx, async (tx) => {
              const chapter = await tx.chapters.findChapterById(command.chapterId);
              // chapter?.deletedAt !== null 同时覆盖「不存在(null)」与「已软删」→ 收窄 chapter 为非空（同 getChapter 范式）。
              if (chapter?.deletedAt !== null) {
                throw new DomainError("chapter.not_found", { params: { chapter_id: command.chapterId } });
              }
              const conflict = classifyPublishConflict(command, chapter);
              if (conflict !== null) throw conflict;
              // submit_for_review 的状态前置也在 commit 前校验（§3.5-①「状态前置」）：非法迁移在此 final 拒，
              // 避免「commit 已落、tx2 step4 才发现状态不可迁」产生 Gitea 孤儿。tx2 step4 用 publish 后现状再校一次（防御）。
              if (command.submitForReview && !chapterTransitionAllowed(chapter.status, "REVIEWING")) {
                throw new DomainError("chapter.invalid_transition", {
                  params: { from_status: chapter.status, to_status: "REVIEWING" }
                });
              }
              if (chapter.draftContentTemp === null) {
                // M1：无 L2 草稿可发布（§4.1 step1）。saveDraft 落地后此分支即「无草稿不可发」常态校验。
                throw new DomainError("chapter.not_found", {
                  message: "无草稿可发布（M1 无 draft_content_temp）",
                  params: { chapter_id: command.chapterId }
                });
              }
              const project = await tx.projects.findProjectById(chapter.projectId);
              if (project?.deletedAt !== null) {
                // 项目软删 / 不存在 → 章节不可发布（按 not_found 统一对外）。
                throw new DomainError("chapter.not_found", { params: { chapter_id: command.chapterId } });
              }
              return {
                projectId: chapter.projectId,
                gitRepoPath: project.gitRepoPath, // 权威取 projects.git_repo_path（不硬编码 repos/{id} 约定）
                content: chapter.draftContentTemp, // 回调内已判非空 → 收窄为 string 带出
                chapterNumber: chapter.chapterNumber
              };
            });
            // ② content_hash + change_size；③ commitFile（D3 幂等）。Gitea 失败 → gitea.unavailable(503, retryable)。
            const filePath = buildChapterFilePath(read.chapterNumber);
            const contentHash = sha256Hex(read.content);
            try {
              const head = await deps.gitContentStore.getFile(read.gitRepoPath, filePath, PUBLISH_BRANCH);
              const changeSize = read.content.length - (head?.content.length ?? 0);
              const commit = await deps.gitContentStore.commitFile({
                gitRepoPath: read.gitRepoPath,
                filePath,
                content: read.content,
                contentHash,
                message: command.commitMessage,
                author: buildCommitAuthor(effectCtx)
              });
              return {
                sha: commit.sha,
                reused: commit.reused,
                contentHash,
                changeSize,
                projectId: read.projectId
              };
            } catch (err) {
              if (err instanceof DomainError) throw err; // 预校验 DomainError 已在 read 阶段抛出，此处仅防御
              throw new DomainError("gitea.unavailable", {
                idempotencyFinal: false, // retryable：副作用「可能已发生」，同 key 重试 content_hash 自愈（§3.3）
                message: "Gitea 提交 / 读取失败",
                cause: err
              });
            }
          }
        },
        // ── tx2：业务原子写（§4.2）。effect = 钩子产出 ──
        async (tx, effect) => {
          // submit_for_review → USER_REVIEW/APPROVED → REVIEWING（§7 / 状态机表）。抽成 helper 供
          // 「无变化短路」与「正常发布」两分支共用——否则短路分支会静默丢迁移（review P1）。
          // 入参 chapter 为该分支拿到的章节现状：其 revision 即 updateChapterStatus 乐观锁
          //（正常路径 publishGitRef 已 +1 → published.revision；短路路径 clearPublishedDraft 不动主行 → cleared.revision）。
          const applySubmitForReview = async (chapter: ChapterRecord): Promise<ChapterRecord> => {
            if (!command.submitForReview) return chapter;
            const fromStatus = chapter.status;
            if (!chapterTransitionAllowed(fromStatus, "REVIEWING")) {
              throw new DomainError("chapter.invalid_transition", {
                params: { from_status: fromStatus, to_status: "REVIEWING" }
              });
            }
            const transitioned = await tx.chapters.updateChapterStatus({
              chapterId: command.chapterId,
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
              projectId: effect.projectId,
              kind: "chapter.status_changed",
              actorType: "user",
              actorId: ctx.userId,
              entityRef: { kind: "chapter", id: command.chapterId },
              payload: { from_status: fromStatus, to_status: "REVIEWING" },
              traceId: requestContext.traceId
            });
            return transitioned;
          };

          // step0 无变化短路（D10 / review #1）：reused 且版本行已存在 → 不新增版本/事件，仅清草稿收口。
          if (effect.reused) {
            const existing = await tx.chapterVersions.findByGitRef(command.chapterId, effect.sha);
            if (existing !== null) {
              const cleared = await tx.chapters.clearPublishedDraft({
                chapterId: command.chapterId,
                expectedDraftRevision: command.draftRevision
              });
              if (cleared === null) {
                throw new DomainError("chapter.draft_revision_conflict", {
                  params: { chapter_id: command.chapterId }
                });
              }
              // 无变化也要兑现 submit_for_review 迁移（否则「点了重新提交审核却没进审核流」静默失败，review P1）。
              const finalChapter = await applySubmitForReview(cleared);
              return { chapter: finalChapter, version: existing, commitMessage: command.commitMessage };
            }
            // reused 但无版本行 → §3.5-③ 崩溃自愈：复用 SHA 正常补登版本行 + 事件，落入 step1–4。
          }
          // step1 publishGitRef 三锁原子（§4.2）。
          const published = await tx.chapters.publishGitRef({
            chapterId: command.chapterId,
            gitRef: effect.sha,
            expectedRevision: command.chapterRevision,
            expectedDraftRevision: command.draftRevision,
            expectedBaseGitRef: command.baseGitRef
          });
          if (published === null) {
            // 预校验已过却 UPDATE 未命中 = commit 后被真并发改写（§3.5-④）：再读现状定错误码，final 409，残留 commit 交对账。
            const current = await tx.chapters.findChapterById(command.chapterId);
            if (current?.deletedAt !== null) {
              throw new DomainError("chapter.not_found", { params: { chapter_id: command.chapterId } });
            }
            throw (
              classifyPublishConflict(command, current) ??
              new DomainError("chapter.revision_conflict", { params: { chapter_id: command.chapterId } })
            );
          }
          // step2 insertVersion（append-only；source=author，note=null：M1 publish 无版本备注，commit message 另存事件/Gitea）。
          // 唯一约束 (tenant,project,chapter,git_ref) 撞车（极窄并发自愈竞态）→ 翻成 final 409，避免冒泡成未分类 500
          //（review P2；与 createChapter 对 insertChapter 的处理同范式）。
          let version: ChapterVersionRecord;
          try {
            version = await tx.chapterVersions.insertVersion({
              id: versionId,
              tenantId: ctx.tenantId,
              projectId: effect.projectId,
              chapterId: command.chapterId,
              gitRef: effect.sha,
              source: "author",
              note: null,
              createdByUserId: ctx.userId
            });
          } catch (err) {
            if (err instanceof RepositoryConflictError && err.code === "chapter.git_ref_conflict") {
              throw new DomainError("chapter.git_ref_conflict", {
                params: { chapter_id: command.chapterId }
              });
            }
            throw err;
          }
          // step3 append chapter.published（与业务行同事务原子，§7.2）。
          await tx.eventStore.append({
            tenantId: ctx.tenantId,
            projectId: effect.projectId,
            kind: "chapter.published",
            actorType: "user",
            actorId: ctx.userId,
            entityRef: { kind: "chapter", id: command.chapterId },
            gitRef: effect.sha,
            payload: {
              git_ref: effect.sha,
              idempotency_key: opts.idempotencyKey,
              commit_message: command.commitMessage,
              content_hash: effect.contentHash,
              change_size: effect.changeSize
            },
            traceId: requestContext.traceId
          });
          // step4 submit_for_review 迁移（与短路分支共用 helper）。
          const finalChapter = await applySubmitForReview(published);
          return { chapter: finalChapter, version, commitMessage: command.commitMessage };
        }
      );
    },

    async listVersions(ctx, chapterId, query) {
      // ① 短租户事务：校验章节属租户（not_found）+ 取建仓路径/章节号 + PG 版本分页（分页权威，§5.1-2）。
      const read = await deps.withTenantTransaction(ctx, async (tx) => {
        const chapter = await tx.chapters.findChapterById(chapterId);
        if (chapter?.deletedAt !== null) {
          throw new DomainError("chapter.not_found", { params: { chapter_id: chapterId } });
        }
        const project = await tx.projects.findProjectById(chapter.projectId);
        if (project?.deletedAt !== null) {
          // 项目软删 / 不存在 → 章节版本不可读（按 not_found 统一对外）。
          throw new DomainError("chapter.not_found", { params: { chapter_id: chapterId } });
        }
        const page = await tx.chapterVersions.listVersions(chapterId, query);
        return { page, gitRepoPath: project.gitRepoPath, chapterNumber: chapter.chapterNumber };
      });
      // ② 空页不调 Gitea（无版本 → 无 message 可取，避免无谓的 gitea.unavailable 噪声）。
      if (read.page.items.length === 0) {
        return { items: [], nextCursor: read.page.nextCursor };
      }
      // ③ 事务外取 message：以本页最新 sha 为历史起点拉 commit（深页也正确），建 sha→message 映射回填。
      const filePath = buildChapterFilePath(read.chapterNumber);
      // items 非空（②已判），?. ?? 仅为 noUncheckedIndexedAccess 类型收窄；回退值实际不可达。
      const firstSha = read.page.items[0]?.gitRef ?? PUBLISH_BRANCH;
      const commits = await callGitea("listVersions commits", () =>
        deps.gitHistoryReader.listCommits(read.gitRepoPath, filePath, {
          ref: firstSha,
          limit: read.page.items.length + VERSION_MESSAGE_FETCH_BUFFER
        })
      );
      const messageBySha = new Map(commits.map((commit) => [commit.sha, commit.message]));
      const items = read.page.items.map((version) => ({
        version,
        // 落映射窗口外的孤儿（M1≈0）→ 空串，权威 message 仍可由 GET /versions/{sha} 自纠（§5.1-2）。
        commitMessage: messageBySha.get(version.gitRef) ?? ""
      }));
      return { items, nextCursor: read.page.nextCursor };
    },

    async getVersion(ctx, chapterId, sha) {
      // ① 短租户事务：校验章节 + 取版本行（未登记 → version_not_found）+ 建仓路径/章节号。
      const read = await deps.withTenantTransaction(ctx, async (tx) => {
        const chapter = await tx.chapters.findChapterById(chapterId);
        if (chapter?.deletedAt !== null) {
          throw new DomainError("chapter.not_found", { params: { chapter_id: chapterId } });
        }
        const version = await tx.chapterVersions.findByGitRef(chapterId, sha);
        if (version === null) {
          // 该 sha 不是本章节已登记版本 → 版本不存在（对齐 §5 / 契约错误面 gitea.version_not_found）。
          throw new DomainError("gitea.version_not_found", { params: { chapter_id: chapterId, sha } });
        }
        const project = await tx.projects.findProjectById(chapter.projectId);
        if (project?.deletedAt !== null) {
          throw new DomainError("chapter.not_found", { params: { chapter_id: chapterId } });
        }
        return { version, gitRepoPath: project.gitRepoPath, chapterNumber: chapter.chapterNumber };
      });
      // ② 事务外取正文（getFile by sha；null=404 → version_not_found，区别于抛错的 unavailable）。
      const filePath = buildChapterFilePath(read.chapterNumber);
      const file = await callGitea("getVersion getFile", () =>
        deps.gitContentStore.getFile(read.gitRepoPath, filePath, sha)
      );
      if (file === null) {
        // PG 有版本行但 Gitea 取不到正文（commit GC / ref 失效）→ 版本不存在。
        throw new DomainError("gitea.version_not_found", { params: { chapter_id: chapterId, sha } });
      }
      // ③ 取该 commit 的 message（ref=sha, limit 1）；取不到回退空串（极罕见，正文已拿到不致命）。
      const commits = await callGitea("getVersion listCommits", () =>
        deps.gitHistoryReader.listCommits(read.gitRepoPath, filePath, { ref: sha, limit: 1 })
      );
      return { version: read.version, content: file.content, commitMessage: commits[0]?.message ?? "" };
    },

    async diffVersions(ctx, chapterId, baseSha, headSha) {
      // ① 短租户事务：校验章节属租户 + 取建仓路径/章节号（diff 不要求 sha 已登记，按 Gitea 是否有正文判定）。
      const read = await deps.withTenantTransaction(ctx, async (tx) => {
        const chapter = await tx.chapters.findChapterById(chapterId);
        if (chapter?.deletedAt !== null) {
          throw new DomainError("chapter.not_found", { params: { chapter_id: chapterId } });
        }
        const project = await tx.projects.findProjectById(chapter.projectId);
        if (project?.deletedAt !== null) {
          throw new DomainError("chapter.not_found", { params: { chapter_id: chapterId } });
        }
        return { gitRepoPath: project.gitRepoPath, chapterNumber: chapter.chapterNumber };
      });
      // ② 事务外并行取两版正文。任一 null（404）→ version_not_found；任一抛错 → unavailable（Promise.all 短路）。
      const filePath = buildChapterFilePath(read.chapterNumber);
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
