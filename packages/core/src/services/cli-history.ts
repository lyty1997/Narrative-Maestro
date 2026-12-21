/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：在持有作品和原许可时读取主会话历史，网页作者和外部助手使用独立的可见范围。
 */

import type { CliCredential } from "../repositories/cli-pair.ts";
import type { PageQuery, TenantContext } from "../context.ts";
import type { TenantDb } from "../db/transaction.ts";
import type { CliHistoryPage } from "../repositories/cli-repository.ts";
import { DomainError } from "../errors.ts";
import { cliActor, requireCliGrant } from "./cli-access.ts";
import { requireCliBasis, currentCliGrant } from "./cli-basis.ts";
import type { CliServiceDeps } from "./cli-service.ts";

export interface CliHistoryService {
  read(pairCode: CliCredential, query: PageQuery): Promise<CliHistoryPage>;
  author(actor: TenantContext, project: string, query: PageQuery): Promise<CliHistoryPage>;
}
async function main(tx: TenantDb, projectId: string) {
  const conversation = await tx.conversations.findMainByProject(projectId);
  if (conversation?.deletedAt !== null) throw new DomainError("cli.resource_not_found");
  return conversation;
}
export function createCliHistoryService(deps: CliServiceDeps): CliHistoryService {
  return {
    async read(code, query) {
      const actor = await cliActor(deps, code);
      return deps.withTenantTransaction(actor, async (tx) => {
        const g = await requireCliGrant(tx, code);
        if (!g.directorChat && !g.historyMessageIds?.length) throw new DomainError("cli.scope_denied");
        await requireCliBasis(tx, g);
        const { id, revision } = await main(tx, g.projectId);
        const page = await tx.cli.history.messages(g.projectId, id, query, g);
        const pending = g.directorChat ? await tx.cli.director.pending(g, revision) : null;
        await currentCliGrant(tx, g);
        return { ...page, revision, pending };
      });
    },
    author(ctx, projectId, query) {
      return deps.withTenantTransaction(ctx, async (tx) => {
        if (!(await tx.projects.lockActiveProjectById(projectId, "share")))
          throw new DomainError("project.not_found");
        const { id, revision } = await main(tx, projectId);
        return { ...(await tx.cli.history.messages(projectId, id, query, null)), revision, pending: null };
      });
    }
  };
}
