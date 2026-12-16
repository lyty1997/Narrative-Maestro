/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：区分同一凭据入口的书目和单书许可，复核数据库时钟、原登录与作品。
 */

import type { TenantContext } from "../context.ts";
import type { TenantDb, WithSystemTransaction } from "../db/transaction.ts";
import { DomainError } from "../errors.ts";
import type { CliGrantRecord, CliCatalogRecord } from "../repositories/cli-repository.ts";
import { currentCliGrant } from "./cli-basis.ts";

export async function cliActor(
  deps: { readonly withSystemTransaction: WithSystemTransaction },
  pairCode: string
): Promise<TenantContext> {
  const actor = await deps.withSystemTransaction((tx) => tx.cliIdentity.resolve(pairCode));
  if (!actor) throw new DomainError("cli.grant_invalid");
  return actor;
}

export type CliAccessRecord = CliGrantRecord | CliCatalogRecord;
export async function currentCliAccess(tx: TenantDb, ref: CliAccessRecord): Promise<CliAccessRecord> {
  if ("projectId" in ref) return currentCliGrant(tx, ref);
  const current = await tx.cli.catalog.get(ref.id);
  if (current?.state !== "active") throw new DomainError("cli.grant_invalid");
  return current;
}

// SELECT 的投影可能早于锁等待。先固定授权和当前作品，再以数据库实时时钟核对原登录及截止点。
export async function requireCliAccess(
  tx: TenantDb,
  pairCode: string,
  mode: "share" | "update" = "share"
): Promise<CliAccessRecord> {
  // 先识别作品，再按作品、授权的固定次序加锁，避免交回问答与撤回许可互等。
  const ref = await tx.cli.findByCode(pairCode);
  if (ref) {
    if (!(await tx.projects.lockActiveProjectById(ref.projectId, "share")))
      throw new DomainError("cli.grant_invalid");
    if ((await tx.cli.lockByCode(pairCode, mode))?.id !== ref.id) throw new DomainError("cli.grant_invalid");
    return currentCliGrant(tx, ref);
  }
  const id = await tx.cli.catalog.lockByCode(pairCode);
  if (!id) throw new DomainError("cli.grant_invalid");
  const current = await tx.cli.catalog.get(id);
  if (current?.state !== "active") throw new DomainError("cli.grant_invalid");
  return current;
}
export async function requireCliGrant(
  tx: TenantDb,
  pairCode: string,
  mode: "share" | "update" = "share"
): Promise<CliGrantRecord> {
  const grant = await requireCliAccess(tx, pairCode, mode);
  if (!("projectId" in grant)) throw new DomainError("cli.scope_denied");
  return grant;
}
