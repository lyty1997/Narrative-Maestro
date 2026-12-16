/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：将单次配对与原登录绑定，集中处理授权、状态、撤回和租户内再次裁决。
 */

import { createUuidV7 } from "@narrative-maestro/shared";
import type { TenantContext, CommandContext, PageQuery, Page } from "../context.ts";
import type {
  IdempotentOutcome,
  TenantDb,
  WithIdempotentUnitOfWork,
  WithSystemTransaction,
  WithTenantTransaction
} from "../db/transaction.ts";
import { DomainError } from "../errors.ts";
import type { CliGrantInput, CliGrantRecord } from "../repositories/cli-repository.ts";
import { lockCliBasis } from "./cli-basis.ts";
import { computeRequestHash } from "./request-hash.ts";

export interface CliService {
  create(
    ctx: TenantContext,
    sessionDigest: string,
    grant: CliGrantInput,
    opts: CommandContext
  ): Promise<IdempotentOutcome<CliGrantRecord>>;
  list(ctx: TenantContext, projectId: string, query: PageQuery): Promise<Page<CliGrantRecord>>;
  revoke(
    ctx: TenantContext,
    projectId: string,
    id: string,
    opts: CommandContext
  ): Promise<IdempotentOutcome<CliGrantRecord>>;
  status(pairCode: string): Promise<CliGrantRecord>;
}

export interface CliServiceDeps {
  readonly withTenantTransaction: WithTenantTransaction;
  readonly withSystemTransaction: WithSystemTransaction;
  readonly withIdempotentUnitOfWork: WithIdempotentUnitOfWork;
  readonly toGrantSnapshot: (grant: CliGrantRecord) => unknown;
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

// SELECT 的投影可能早于锁等待。先固定授权和当前作品，再以数据库实时时钟核对原登录及截止点。
export async function requireCliGrant(
  tx: TenantDb,
  pairCode: string,
  mode: "share" | "update" = "share"
): Promise<CliGrantRecord> {
  const ref = await tx.cli.lockByCode(pairCode, mode);
  if (!ref || !(await tx.projects.lockActiveProjectById(ref.projectId, "share")))
    throw new DomainError("cli.grant_invalid");
  const grant = await tx.cli.findById(ref.projectId, ref.id);
  if (grant?.state !== "active") throw new DomainError("cli.grant_invalid");
  return grant;
}

export function createCliService(deps: CliServiceDeps): CliService {
  return {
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
          const target = await lockCliBasis(tx, grant);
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
        return tx.cli.list(projectId, query);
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
      const actor = await deps.withSystemTransaction((tx) => tx.cliIdentity.resolve(pairCode));
      if (!actor) throw new DomainError("cli.grant_invalid");
      return deps.withTenantTransaction(actor, (tx) => requireCliGrant(tx, pairCode));
    }
  };
}
