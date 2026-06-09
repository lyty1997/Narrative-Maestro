/**
 * ChapterService facade（§8.2 / §8.3 / §8.5）的工厂实现。
 *
 * 分层同 ProjectService：入参/出参 domain，wire 映射在 apps/api 边界。
 * createChapter 走 withIdempotentUnitOfWork（§7.2）；getChapter / listChapters 读；
 * publish（§8.3）需 Gitea commit，顺延 A.11——interface 保留方法，工厂实现先 reject。
 */
import { createUuidV7 } from "@narrative-maestro/shared";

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
import { computeRequestHash } from "./request-hash.ts";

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
  // 📌 顺延 A.11（§8.3：需 Gitea commit + chapter_versions）。interface 保留签名，本切片不实现。
  publish(
    ctx: TenantContext,
    requestContext: RequestContext,
    command: PublishChapterCommand,
    opts: CommandContext
  ): Promise<{ chapter: ChapterRecord; version: ChapterVersionRecord }>;
}

export interface ChapterServiceDeps {
  readonly withTenantTransaction: WithTenantTransaction;
  readonly withIdempotentUnitOfWork: WithIdempotentUnitOfWork;
  // domain ChapterRecord → JSON-safe 资源快照（A.08 路由注入真实 wire mapper；core 不 import wire DTO）。
  readonly toChapterSnapshot: (chapter: ChapterRecord) => unknown;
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

    // 📌 顺延 A.11：publish 需 Gitea commit（§8.3）。本切片无路由调用它；接通 Gitea client 后实现。
    // 故意不声明参数：实现可比 interface 少参（TS 允许），既满足签名又不留 unused 参数。
    publish() {
      return Promise.reject(new Error("ChapterService.publish 未实现：顺延 A.11（需 Gitea client）"));
    }
  };
}
