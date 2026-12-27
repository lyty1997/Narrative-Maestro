/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：在作者事务核对既有交付、原章与当时选材，查阅和采纳均不重启授权。
 */

import { isDeepStrictEqual } from "node:util";
import type { TenantDb } from "../db/transaction.ts";
import { DomainError } from "../errors.ts";
import type {
  CliGrantRecord,
  CliStoredContribution,
  CliContributionDetailRecord
} from "../repositories/cli-repository.ts";
import { lockCliBasis } from "./cli-basis.ts";

export async function readGrant(tx: TenantDb, projectId: string, id: string): Promise<CliGrantRecord> {
  const grant = await tx.cli.findById(projectId, id);
  if (!grant) throw new DomainError("cli.resource_not_found");
  return grant;
}

export async function requireReceived(
  tx: TenantDb,
  projectId: string,
  id: string,
  draftChapterId?: string
): Promise<CliStoredContribution> {
  const item = await tx.cli.contribution(projectId, id);
  if (!item || (draftChapterId !== undefined && (item.chapterId !== draftChapterId || item.kind !== "draft")))
    throw new DomainError("cli.resource_not_found");
  return item;
}

export async function readReceived(
  tx: TenantDb,
  projectId: string,
  id: string,
  draftChapterId?: string
): Promise<CliContributionDetailRecord> {
  const received = await requireReceived(tx, projectId, id, draftChapterId);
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
}
