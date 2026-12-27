/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：区分同一凭据入口的书目和单书许可，复核数据库时钟、原登录与作品。
 */

import { cliExecutorMatches, type CliExecutor } from "@narrative-maestro/shared";
import type { CliCredential } from "../repositories/cli-pair.ts";
import type { TenantContext } from "../context.ts";
import type { TenantDb, WithSystemTransaction } from "../db/transaction.ts";
import { DomainError } from "../errors.ts";
import type { CliGrantRecord, CliCatalogRecord } from "../repositories/cli-repository.ts";
import { currentCliGrant } from "./cli-basis.ts";

export async function cliActor(
  deps: { readonly withSystemTransaction: WithSystemTransaction },
  source: CliCredential
): Promise<TenantContext> {
  const actor = await deps.withSystemTransaction(async (tx) => {
    if (typeof source === "string") return tx.cliIdentity.resolve(source);
    const current = await tx.cliIdentity.inspect(source);
    return current && "actor" in current ? current.actor : null;
  });
  if (!actor) throw new DomainError("cli.grant_invalid");
  return actor;
}

// 首次写入才检查声明。原号改签先由已有的幂等摘要拒绝。
export function checkCliExecutor(
  grant: CliGrantRecord,
  op: "submit" | "director.reply",
  executor: CliExecutor | undefined
) {
  if (
    grant.binding &&
    "assistant" in grant.binding &&
    !cliExecutorMatches(grant.binding.assistant, op, executor)
  )
    throw new DomainError("request.validation_failed");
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
  source: CliCredential,
  mode: "share" | "update" = "share"
): Promise<CliAccessRecord> {
  // 先识别作品，再按作品、授权的固定次序加锁，避免交回问答与撤回许可互等。
  const pairCode = typeof source === "string" ? source : source.pairCode;
  const ref = await tx.cli.findByCode(pairCode);
  if (ref) {
    if (!(await tx.cli.lockSource(ref.projectId, ref.id))) throw new DomainError("cli.grant_invalid");
    if ((await tx.cli.lockByCode(pairCode, mode))?.id !== ref.id) throw new DomainError("cli.grant_invalid");
    const current = await currentCliGrant(tx, ref);
    if (typeof source !== "string" && current.binding?.session_id !== source.sessionId)
      throw new DomainError("cli.grant_invalid");
    return current;
  }
  const id = await tx.cli.catalog.lockByCode(pairCode);
  if (!id) throw new DomainError("cli.grant_invalid");
  const current = await tx.cli.catalog.get(id);
  if (
    current?.state !== "active" ||
    (typeof source !== "string" && current.binding?.session_id !== source.sessionId)
  )
    throw new DomainError("cli.grant_invalid");
  return current;
}
export async function requireCliGrant(
  tx: TenantDb,
  source: CliCredential,
  mode: "share" | "update" = "share"
): Promise<CliGrantRecord> {
  const grant = await requireCliAccess(tx, source, mode);
  if (!("projectId" in grant)) throw new DomainError("cli.scope_denied");
  return grant;
}
