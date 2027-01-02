/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：签发、查回并撤回作品检索权限，检索前后核对许可且不打开任何正文。
 */

import type { CliCredential } from "../repositories/cli-pair.ts";
import { createUuidV7 } from "@narrative-maestro/shared";
import type { TenantContext, CommandContext, Page, PageQuery } from "../context.ts";
import type { TenantDb, IdempotentOutcome } from "../db/transaction.ts";
import { DomainError } from "../errors.ts";
import type {
  CliCatalogRecord,
  CliBook,
  CliCatalogInput,
  CliSearch
} from "../repositories/cli-repository.ts";
import type { CliServiceDeps } from "./cli-service.ts";
import { computeRequestHash } from "./request-hash.ts";
import { cliActor, requireCliAccess, currentCliAccess } from "./cli-access.ts";

export interface CliCatalogService {
  authorize(
    ctx: TenantContext,
    sessionDigest: string,
    input: CliCatalogInput,
    opts: CommandContext
  ): Promise<IdempotentOutcome<CliCatalogRecord>>;
  list(ctx: TenantContext, query: PageQuery): Promise<Page<CliCatalogRecord>>;
  revoke(ctx: TenantContext, id: string, opts: CommandContext): Promise<IdempotentOutcome<CliCatalogRecord>>;
  search(pairCode: CliCredential, query: CliSearch): Promise<Page<CliBook>>;
  show(pairCode: CliCredential, id: string): Promise<CliBook>;
}
async function read(tx: TenantDb, id: string): Promise<CliCatalogRecord> {
  const grant = await tx.cli.catalog.get(id);
  if (!grant) throw new DomainError("cli.resource_not_found");
  return grant;
}
export function createCatalogService(deps: CliServiceDeps): CliCatalogService {
  const common = {
    resourceType: "cli_catalog_grant",
    resourceIdOf: (g: CliCatalogRecord) => g.id,
    toSnapshot: deps.toCatalogSnapshot
  };
  async function lookup<T>(
    code: CliCredential,
    query: (tx: TenantDb, ids: readonly string[], id: string) => Promise<T>
  ): Promise<T> {
    const actor = await cliActor(deps, code);
    return deps.withTenantTransaction(actor, async (tx) => {
      const grant = await requireCliAccess(tx, code);
      const ids = "projectId" in grant ? [grant.projectId] : grant.projectIds;
      const result = await query(tx, ids, grant.id);
      await currentCliAccess(tx, grant);
      return result;
    });
  }
  return {
    authorize(ctx, sessionDigest, input, opts) {
      const grant = {
        pairCode: input.pairCode,
        ...(input.shared && { shared: true as const }),
        ...(input.pairSessionId !== undefined && { pairSessionId: input.pairSessionId }),
        projectIds: [...new Set(input.projectIds)].sort()
      };
      return deps.withIdempotentUnitOfWork<CliCatalogRecord>(
        ctx,
        {
          ...opts,
          ...common,
          requestHash: computeRequestHash(opts.operationType, grant),
          successStatus: 201
        },
        async (tx) => {
          const id = createUuidV7();
          await tx.cli.catalog.insert({ ...grant, id, sessionDigest });
          const created = await read(tx, id);
          if (created.state !== "active") throw new DomainError("auth.session_expired");
          return created;
        }
      );
    },
    list(ctx, query) {
      return deps.withTenantTransaction(ctx, (tx) => tx.cli.catalog.list(query));
    },
    revoke(ctx, id, opts) {
      return deps.withIdempotentUnitOfWork<CliCatalogRecord>(
        ctx,
        {
          ...opts,
          ...common,
          requestHash: computeRequestHash(opts.operationType, { id }),
          successStatus: 200
        },
        async (tx) => {
          await tx.cli.catalog.revoke(id);
          return read(tx, id);
        }
      );
    },
    search(code, query) {
      return lookup(code, (tx, ids, id) => tx.cli.catalog.search(id, ids, query));
    },
    async show(code, id) {
      const book = await lookup(code, (tx, ids) => tx.cli.catalog.find(ids, id));
      if (!book) throw new DomainError("cli.resource_not_found");
      return book;
    }
  };
}
