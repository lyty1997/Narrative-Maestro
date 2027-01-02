/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：将单次配对与原登录绑定，集中处理授权、状态、撤回和租户内再次裁决。
 */

import { isDeepStrictEqual } from "node:util";
import { CLI_REQUEST_MS, createUuidV7, type CliContext } from "@narrative-maestro/shared";
import type { TenantContext, CommandContext, PageQuery, Page, RequestContext } from "../context.ts";
import type {
  IdempotentOutcome,
  TenantDb,
  WithIdempotentUnitOfWork,
  WithSystemTransaction,
  WithTenantTransaction
} from "../db/transaction.ts";
import { grantInstant } from "../domain/cli-grant-instant.ts";
import { ContentSafetyDomainError, DomainError } from "../errors.ts";
import type {
  CliGrantInput,
  CliGrantPage,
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
import { readReceived, readGrant } from "./cli-contribution.ts";
import { computeRequestHash } from "./request-hash.ts";
import { cliGrantEndCommand, cliGrantActivityCommand, type CliActivityTarget } from "./cli-grant-command.ts";

import { createPairService } from "./cli-pair.ts";
import type { CliSessionProof, CliCredential } from "../repositories/cli-pair.ts";
import {
  checkCliExecutor,
  requireCliAccess,
  requireCliGrant,
  cliActor,
  type CliAccessRecord
} from "./cli-access.ts";
import { createCatalogService, type CliCatalogService } from "./cli-catalog.ts";
import { createRenewalService } from "./cli-renewal.ts";

import { cliMain, createCliDirectorService, type CliDirectorService } from "./cli-director.ts";
import type { DirectorMainTurnLeaseService } from "./director-main-turn-lease.ts";
import { createCliHistoryService, type CliHistoryService } from "./cli-history.ts";
export type CliStatusRecord = CliAccessRecord & {
  readonly conversationRevision?: number;
  readonly pendingTurnId?: string | null;
};
export interface CliService {
  readonly director: CliDirectorService;
  readonly pairing: ReturnType<typeof createPairService>;
  readonly renewal: ReturnType<typeof createRenewalService>;
  endSession(source: CliSessionProof, operationId: string): Promise<IdempotentOutcome<{ ended: true }>>;
  sessionStatus(source: CliSessionProof): Promise<CliStatusRecord | { pendingUntil: Date }>;
  readonly history: CliHistoryService;
  readonly catalog: CliCatalogService;
  activity(
    ctx: TenantContext,
    sessionDigest: string,
    target: CliActivityTarget,
    opts: CommandContext
  ): Promise<IdempotentOutcome<{ updated: boolean }>>;
  create(
    ctx: TenantContext,
    sessionDigest: string,
    grant: CliGrantInput,
    opts: CommandContext
  ): Promise<IdempotentOutcome<CliGrantRecord>>;
  list(ctx: TenantContext, projectId: string, query: PageQuery): Promise<CliGrantPage<CliListedGrantRecord>>;
  extend(
    ctx: TenantContext,
    projectId: string,
    id: string,
    expected: string,
    expires: string,
    opts: CommandContext
  ): Promise<IdempotentOutcome<CliGrantRecord>>;
  detail(ctx: TenantContext, projectId: string, id: string): Promise<CliListedGrantRecord>;
  revoke(
    ctx: TenantContext,
    projectId: string,
    id: string,
    opts: CommandContext
  ): Promise<IdempotentOutcome<CliGrantRecord>>;
  status(pairCode: string): Promise<CliStatusRecord>;
  context(pairCode: CliCredential, signal?: AbortSignal): Promise<CliContext>;
  closeContextReads(): Promise<void>;
  receipt(pairCode: CliCredential, operationId: string): Promise<CliReceiptRecord | CliTurnReceiptRecord>;
  contributions(
    ctx: TenantContext,
    projectId: string,
    query: CliContributionQuery
  ): Promise<Page<CliReceiptRecord>>;
  contribution(ctx: TenantContext, projectId: string, id: string): Promise<CliContributionDetailRecord>;
  submit(
    pairCode: CliCredential,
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
async function checkProject(
  tx: TenantDb,
  projectId: string,
  mode: "share" | "update" = "share"
): Promise<void> {
  if (!(await tx.projects.lockActiveProjectById(projectId, mode)))
    throw new DomainError("cli.resource_not_found");
}

async function withPending(tx: TenantDb, grants: readonly CliGrantRecord[]): Promise<CliListedGrantRecord[]> {
  const turns = await tx.cli.director.latest(
    grants.filter((g) => g.directorChat && g.state === "active").map((g) => g.id)
  );
  return grants.map((g) => {
    const pendingTurn = turns.get(g.id);
    return pendingTurn ? { ...g, pendingTurn } : g;
  });
}

async function readContext(
  deps: CliServiceDeps,
  pairCode: CliCredential,
  signal: AbortSignal
): Promise<CliContext> {
  signal.throwIfAborted();
  const actor = await cliActor(deps, pairCode);
  signal.throwIfAborted();
  const snapshot = () =>
    deps.withTenantTransaction(actor, async (tx) => {
      signal.throwIfAborted();
      const grant = await requireCliGrant(tx, pairCode);
      signal.throwIfAborted();
      const project = await tx.projects.findProjectById(grant.projectId);
      if (project?.deletedAt !== null) throw new DomainError("cli.grant_invalid");
      const { sources } = await requireCliBasis(tx, grant, signal);
      return { repo: project.gitRepoPath, basis_id: grant.basisId, question: grant.question, sources };
    });
  // 读文件不能占着撤权与改稿需要的行锁。真正交付前再次核对原登录和同一批原件。
  const original = await snapshot();
  const materials = await readCliOriginals(
    deps.gitContentStore,
    original.repo,
    original.sources,
    signal,
    async (lastFile) => {
      if (lastFile) {
        if (!isDeepStrictEqual(original, await snapshot())) throw new DomainError("cli.basis_changed");
      } else {
        await deps.withTenantTransaction(actor, (tx) => {
          signal.throwIfAborted();
          return requireCliGrant(tx, pairCode);
        });
      }
    }
  );
  signal.throwIfAborted();
  return { question: original.question, basis_id: original.basis_id, materials };
}

// 旧行可能按原时区和小数位记账。只兼容本次完整命令的原表示，不凭授权号或响应推算旧输入。
function grantHashes(ctx: CommandContext, original: object, normalized: object) {
  const requestHash = computeRequestHash(ctx.operationType, normalized);
  if (normalized === original) return { requestHash };
  const previous = computeRequestHash(ctx.operationType, original);
  return previous === requestHash ? { requestHash } : { requestHash, compatibleRequestHashes: [previous] };
}

export function createCliService(deps: CliServiceDeps): CliService {
  const shutdown = new AbortController();
  const reads = new Set<Promise<CliContext>>();
  async function status(actor: TenantContext, pairCode: CliCredential): Promise<CliStatusRecord> {
    return deps.withTenantTransaction(actor, async (tx) => {
      const grant = await requireCliAccess(tx, pairCode);
      if (!("projectId" in grant) || !grant.directorChat) return grant;
      const main = await cliMain(tx, grant);
      const pending = await tx.cli.director.pending(grant, main.revision);
      await currentCliGrant(tx, grant);
      return { ...grant, conversationRevision: main.revision, pendingTurnId: pending?.id ?? null };
    });
  }
  return {
    pairing: createPairService(deps.withSystemTransaction),
    renewal: createRenewalService(deps),
    catalog: createCatalogService(deps),
    director: createCliDirectorService(deps),
    history: createCliHistoryService(deps),
    activity(ctx, sessionDigest, target, opts) {
      const original = structuredClone(target);
      const command = cliGrantActivityCommand(opts, sessionDigest, original);
      const project = original.scope === "project" ? original.projectId : null;
      return deps.withIdempotentUnitOfWork<{ updated: boolean }>(
        ctx,
        {
          ...command,
          successStatus: 200,
          resourceType: project === null ? "cli_catalog_grant" : "cli_grant",
          resourceIdOf: () => original.grantId,
          toSnapshot: ({ updated }) => ({ updated })
        },
        async (tx) => ({ updated: await tx.cli.recordActivity(sessionDigest, original.grantId, project) })
      );
    },
    async create(ctx, sessionDigest, input, opts) {
      const grant = structuredClone(input);
      const { period } = grant;
      const normalized =
        period && "until" in period ? { ...grant, period: { until: grantInstant(period.until) } } : grant;
      return deps.withIdempotentUnitOfWork<CliGrantRecord>(
        ctx,
        {
          ...opts,
          ...grantHashes(opts, grant, normalized),
          successStatus: 201,
          resourceType: "cli_grant",
          resourceIdOf: (g) => g.id,
          toSnapshot: deps.toGrantSnapshot
        },
        async (tx) => {
          await checkProject(tx, grant.projectId, "update");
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
        return { ...page, items: await withPending(tx, page.items) };
      });
    },
    detail(ctx, projectId, id) {
      return deps.withTenantTransaction(ctx, async (tx) => {
        await checkProject(tx, projectId);
        const [item] = await withPending(tx, [await readGrant(tx, projectId, id)]);
        if (!item) throw new DomainError("cli.resource_not_found");
        return item;
      });
    },
    extend(ctx, projectId, id, expected, expires, opts) {
      const command = { projectId, id, expected, expires };
      return deps.withIdempotentUnitOfWork<CliGrantRecord>(
        ctx,
        {
          ...opts,
          ...grantHashes(opts, command, {
            ...command,
            expected: grantInstant(expected),
            expires: grantInstant(expires)
          }),
          successStatus: 200,
          resourceType: "cli_grant",
          resourceIdOf: (g) => g.id,
          toSnapshot: deps.toGrantSnapshot
        },
        async (tx) => {
          await checkProject(tx, projectId, "update");
          if (!(await tx.cli.extend(projectId, id, expected, expires)))
            throw new DomainError("cli.handoff_changed");
          return readGrant(tx, projectId, id);
        }
      );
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
      return status(await cliActor(deps, pairCode), pairCode);
    },
    async endSession(proof, operationId) {
      const source = structuredClone(proof);
      const resolve = () =>
        deps.withSystemTransaction((tx) => tx.cliIdentity.resolveEnd(source, operationId));
      const grant = await resolve();
      if (!grant) throw new DomainError("cli.grant_invalid");
      const command = cliGrantEndCommand(
        {
          deviceId: source.channel?.deviceId ?? null,
          entryId: grant.entryId,
          sessionId: source.sessionId,
          grantId: grant.grantId
        },
        operationId
      );
      const outcome = await deps.withIdempotentUnitOfWork<{ ended: true }>(
        grant.actor,
        {
          ...command,
          successStatus: 200,
          resourceType: grant.projectId === null ? "cli_catalog_grant" : "cli_grant",
          resourceIdOf: () => grant.grantId,
          toSnapshot: () => ({ ended: true })
        },
        async (tx) => {
          if (!(await tx.cli.endPair(source, grant))) throw new DomainError("cli.grant_invalid");
          return { ended: true };
        }
      );
      // 重放也要核实原证明、设备和回执时限。其他查询不允许进入此例外。
      if ((await resolve())?.grantId !== grant.grantId) throw new DomainError("cli.grant_invalid");
      return outcome;
    },
    async sessionStatus(source) {
      const current = await deps.withSystemTransaction((tx) => tx.cliIdentity.inspect(source));
      if (!current) throw new DomainError("cli.grant_invalid");
      if ("pendingUntil" in current) return current;
      return status(current.actor, source);
    },
    async context(pairCode, requestSignal) {
      if (shutdown.signal.aborted) throw new DomainError("system.dependency_unavailable");
      // HTTP 断开可能早于 handler 退出。跨全部材料共用一次期限，停服时等实际读取结束再释放数据库。
      const deadline = new AbortController();
      const timer = setTimeout(() => {
        deadline.abort();
      }, CLI_REQUEST_MS);
      const signal = AbortSignal.any([
        shutdown.signal,
        deadline.signal,
        ...(requestSignal ? [requestSignal] : [])
      ]);
      const read = readContext(deps, pairCode, signal);
      reads.add(read);
      try {
        return await read;
      } catch (cause) {
        if (signal.aborted) throw new DomainError("system.dependency_unavailable");
        throw cause;
      } finally {
        clearTimeout(timer);
        reads.delete(read);
      }
    },
    async closeContextReads() {
      shutdown.abort();
      await Promise.allSettled(reads);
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
        return readReceived(tx, projectId, id);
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
          checkCliExecutor(current, "submit", input.executor);
          if (!current.allow.includes(input.kind)) throw new DomainError("cli.scope_denied");
          if (current.basisId !== input.basisId) throw new DomainError("cli.basis_changed");
          await requireCliBasis(tx, current);
          // 沿用本机同步扫描，不调用站内模型。正文不写入幂等成功快照。
          const source = input.kind === "draft" ? "chapter_draft" : "inspiration";
          const checked = parseContentSafetyResult(await deps.contentSafetyService.check(input.text, source));
          if (!checked.ok) throw new ContentSafetyDomainError(source, checked);
          await currentCliGrant(tx, current);
          return confirmCliWrite(tx, current, await tx.cli.contribute(current, operationId, input));
        }
      );
      // 命中幂等快照时没有执行写事务。撤权后不交付历史回执，原章后来变更不抹去成功事实。
      if (outcome.replayed) await active();
      return outcome;
    }
  };
}
