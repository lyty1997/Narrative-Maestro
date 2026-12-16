/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：将单次配对与原登录绑定，集中处理授权、状态、撤回和租户内再次裁决。
 */

import { isDeepStrictEqual } from "node:util";
import { createUuidV7, type CliContext } from "@narrative-maestro/shared";
import type { TenantContext, CommandContext, PageQuery, Page, RequestContext } from "../context.ts";
import type {
  IdempotentOutcome,
  TenantDb,
  WithIdempotentUnitOfWork,
  WithSystemTransaction,
  WithTenantTransaction
} from "../db/transaction.ts";
import { ContentSafetyDomainError, DomainError } from "../errors.ts";
import type {
  CliGrantInput,
  CliListedGrantRecord,
  CliTurnReceiptRecord,
  CliCatalogRecord,
  CliGrantRecord,
  CliContributionInput,
  CliContributionQuery,
  CliContributionDetailRecord,
  CliReceiptRecord
} from "../repositories/cli-repository.ts";
import { buildContentSafetyAudit } from "./chapter-version-write.ts";
import { parseContentSafetyResult, type ContentSafetyService } from "./content-safety-service.ts";
import {
  confirmCliWrite,
  currentCliGrant,
  lockCliBasis,
  readCliOriginals,
  requireCliBasis
} from "./cli-basis.ts";
import type { GitContentStore } from "./git-content-store.ts";
import { computeRequestHash } from "./request-hash.ts";

import { requireCliAccess, requireCliGrant, cliActor, type CliAccessRecord } from "./cli-access.ts";
import { createCatalogService, type CliCatalogService } from "./cli-catalog.ts";

import { cliMain, createCliDirectorService, type CliDirectorService } from "./cli-director.ts";
import type { DirectorMainTurnLeaseService } from "./director-main-turn-lease.ts";
import { createCliHistoryService, type CliHistoryService } from "./cli-history.ts";
export type CliStatusRecord = CliAccessRecord & {
  readonly conversationRevision?: number;
  readonly pendingTurnId?: string | null;
};
export interface CliService {
  readonly director: CliDirectorService;
  readonly history: CliHistoryService;
  readonly catalog: CliCatalogService;
  create(
    ctx: TenantContext,
    sessionDigest: string,
    grant: CliGrantInput,
    opts: CommandContext
  ): Promise<IdempotentOutcome<CliGrantRecord>>;
  list(ctx: TenantContext, projectId: string, query: PageQuery): Promise<Page<CliListedGrantRecord>>;
  revoke(
    ctx: TenantContext,
    projectId: string,
    id: string,
    opts: CommandContext
  ): Promise<IdempotentOutcome<CliGrantRecord>>;
  status(pairCode: string): Promise<CliStatusRecord>;
  context(pairCode: string): Promise<CliContext>;
  receipt(pairCode: string, operationId: string): Promise<CliReceiptRecord | CliTurnReceiptRecord>;
  contributions(
    ctx: TenantContext,
    projectId: string,
    query: CliContributionQuery
  ): Promise<Page<CliReceiptRecord>>;
  contribution(ctx: TenantContext, projectId: string, id: string): Promise<CliContributionDetailRecord>;
  submit(
    pairCode: string,
    operationId: string,
    input: CliContributionInput,
    request: RequestContext
  ): Promise<IdempotentOutcome<CliReceiptRecord>>;
}

export interface CliServiceDeps {
  readonly leaseService: DirectorMainTurnLeaseService;
  readonly onBackgroundError?: (context: string, error: unknown) => void;
  readonly toTurnSnapshot: (receipt: CliTurnReceiptRecord) => unknown;
  readonly withTenantTransaction: WithTenantTransaction;
  readonly withSystemTransaction: WithSystemTransaction;
  readonly withIdempotentUnitOfWork: WithIdempotentUnitOfWork;
  readonly toCatalogSnapshot: (grant: CliCatalogRecord) => unknown;
  readonly toGrantSnapshot: (grant: CliGrantRecord) => unknown;
  readonly gitContentStore: Pick<GitContentStore, "getFile">;
  readonly contentSafetyService: ContentSafetyService;
  readonly toReceiptSnapshot: (receipt: CliReceiptRecord) => unknown;
}
async function checkProject(tx: TenantDb, projectId: string): Promise<void> {
  if (!(await tx.projects.lockActiveProjectById(projectId, "share")))
    throw new DomainError("cli.resource_not_found");
}
async function readGrant(tx: TenantDb, projectId: string, id: string): Promise<CliGrantRecord> {
  const grant = await tx.cli.findById(projectId, id);
  if (!grant) throw new DomainError("cli.resource_not_found");
  return grant;
}

export function createCliService(deps: CliServiceDeps): CliService {
  return {
    catalog: createCatalogService(deps),
    director: createCliDirectorService(deps),
    history: createCliHistoryService(deps),
    async create(ctx, sessionDigest, input, opts) {
      const grant = structuredClone(input);
      return deps.withIdempotentUnitOfWork<CliGrantRecord>(
        ctx,
        {
          ...opts,
          requestHash: computeRequestHash(opts.operationType, grant),
          successStatus: 201,
          resourceType: "cli_grant",
          resourceIdOf: (g) => g.id,
          toSnapshot: deps.toGrantSnapshot
        },
        async (tx) => {
          await checkProject(tx, grant.projectId);
          const { target } = await lockCliBasis(tx, grant);
          await tx.cli.history.checkSelection(grant.projectId, grant.historyMessageIds ?? []);
          const id = createUuidV7();
          await tx.cli.insert({ ...grant, id, sessionDigest, basisId: createUuidV7(), target });
          const created = await readGrant(tx, grant.projectId, id);
          if (created.state !== "active") throw new DomainError("auth.session_expired");
          return created;
        }
      );
    },
    list(ctx, projectId, query) {
      return deps.withTenantTransaction(ctx, async (tx) => {
        await checkProject(tx, projectId);
        const page = await tx.cli.list(projectId, query);
        const turns = await tx.cli.director.latest(
          page.items.filter((g) => g.directorChat && g.state === "active").map((g) => g.id)
        );
        const items = page.items.map((g) => {
          const pendingTurn = turns.get(g.id);
          return pendingTurn ? { ...g, pendingTurn } : g;
        });
        return { ...page, items };
      });
    },
    revoke(ctx, projectId, id, opts) {
      return deps.withIdempotentUnitOfWork<CliGrantRecord>(
        ctx,
        {
          ...opts,
          requestHash: computeRequestHash(opts.operationType, { projectId, id }),
          successStatus: 200,
          resourceType: "cli_grant",
          resourceIdOf: (g) => g.id,
          toSnapshot: deps.toGrantSnapshot
        },
        async (tx) => {
          await checkProject(tx, projectId);
          await tx.cli.revoke(projectId, id);
          return readGrant(tx, projectId, id);
        }
      );
    },
    async status(pairCode) {
      const actor = await cliActor(deps, pairCode);
      return deps.withTenantTransaction(actor, async (tx) => {
        const grant = await requireCliAccess(tx, pairCode);
        if (!("projectId" in grant) || !grant.directorChat) return grant;
        const main = await cliMain(tx, grant);
        const pending = await tx.cli.director.pending(grant, main.revision);
        await currentCliGrant(tx, grant);
        return { ...grant, conversationRevision: main.revision, pendingTurnId: pending?.id ?? null };
      });
    },
    async context(pairCode) {
      const actor = await cliActor(deps, pairCode);
      const snapshot = () =>
        deps.withTenantTransaction(actor, async (tx) => {
          const grant = await requireCliGrant(tx, pairCode);
          const project = await tx.projects.findProjectById(grant.projectId);
          if (project?.deletedAt !== null) throw new DomainError("cli.grant_invalid");
          const { sources } = await requireCliBasis(tx, grant);
          return { repo: project.gitRepoPath, basis_id: grant.basisId, question: grant.question, sources };
        });
      // 读文件不能占着撤权与改稿需要的行锁。真正交付前再次核对原登录和同一批原件。
      const original = await snapshot();
      const materials = await readCliOriginals(
        deps.gitContentStore,
        original.repo,
        original.sources,
        async (lastFile) => {
          if (lastFile) {
            if (!isDeepStrictEqual(original, await snapshot())) throw new DomainError("cli.basis_changed");
          } else {
            await deps.withTenantTransaction(actor, (tx) => requireCliGrant(tx, pairCode));
          }
        }
      );
      return { question: original.question, basis_id: original.basis_id, materials };
    },
    contributions(ctx, projectId, query) {
      return deps.withTenantTransaction(ctx, async (tx) => {
        await checkProject(tx, projectId);
        return tx.cli.contributions(projectId, query);
      });
    },
    contribution(ctx, projectId, id) {
      return deps.withTenantTransaction(ctx, async (tx) => {
        await checkProject(tx, projectId);
        const received = await tx.cli.contribution(projectId, id);
        if (!received) throw new DomainError("cli.resource_not_found");
        // 作者核对已收到的历史无需激活原授权。只比对保存的版本，不重新读取文件或启动助手。
        const { grantId, ...record } = received;
        const original = await readGrant(tx, projectId, grantId);
        let stale: boolean;
        try {
          const { target } = await lockCliBasis(tx, original);
          stale = !isDeepStrictEqual(target, original.target);
        } catch (error) {
          if (
            !(error instanceof DomainError) ||
            !(error.code === "cli.resource_not_found" || error.code === "cli.basis_changed")
          )
            throw error;
          stale = true;
        }
        return { ...record, question: original.question, materials: original.materials, stale };
      });
    },
    async receipt(pairCode, operationId) {
      const actor = await cliActor(deps, pairCode);
      return deps.withTenantTransaction(actor, async (tx) => {
        const grant = await requireCliGrant(tx, pairCode);
        const receipt =
          (await tx.cli.receipt(grant, operationId)) ??
          (grant.directorChat ? await tx.cli.director.receipt(grant, operationId) : null);
        // 换稿不抹去已交稿的事实。即使查无，也不能向已失权的调用者披露。
        await currentCliGrant(tx, grant);
        if (!receipt) throw new DomainError("cli.resource_not_found");
        return receipt;
      });
    },
    async submit(pairCode, operationId, command, requestContext) {
      const input = { ...command };
      const actor = await cliActor(deps, pairCode);
      const active = () => deps.withTenantTransaction(actor, (tx) => requireCliGrant(tx, pairCode));
      const grant = await active();
      const operationType = "cli.contribution.create";
      const outcome = await deps.withIdempotentUnitOfWork<CliReceiptRecord>(
        actor,
        {
          operationType,
          idempotencyKey: operationType + ":" + operationId,
          requestHash: computeRequestHash(operationType, { grantId: grant.id, ...input }),
          successStatus: 201,
          resourceType: "cli_contribution",
          resourceIdOf: (row) => row.id,
          toSnapshot: deps.toReceiptSnapshot,
          onFinalFailure: buildContentSafetyAudit({
            ctx: actor,
            chapterId: grant.chapterId,
            requestContext,
            resolveBlockedProjectId: () => grant.projectId
          })
        },
        async (tx) => {
          const current = await requireCliGrant(tx, pairCode, "update");
          if (current.id !== grant.id) throw new DomainError("cli.grant_invalid");
          if (current.directorChat && (await tx.cli.director.receipt(current, operationId)))
            throw new DomainError("request.idempotency_conflict");
          if (!current.allow.includes(input.kind)) throw new DomainError("cli.scope_denied");
          if (current.basisId !== input.basisId) throw new DomainError("cli.basis_changed");
          await requireCliBasis(tx, current);
          // 沿用本机同步扫描，不调用站内模型。正文不写入幂等成功快照。
          const source = input.kind === "draft" ? "chapter_draft" : "inspiration";
          const checked = parseContentSafetyResult(await deps.contentSafetyService.check(input.text, source));
          if (!checked.ok) throw new ContentSafetyDomainError(source, checked);
          await currentCliGrant(tx, current);
          return confirmCliWrite(
            tx,
            current,
            await tx.cli.contribute(current, operationId, input.kind, input.text)
          );
        }
      );
      // 命中幂等快照时没有执行写事务。撤权后不交付历史回执，原章后来变更不抹去成功事实。
      if (outcome.replayed) await active();
      return outcome;
    }
  };
}
