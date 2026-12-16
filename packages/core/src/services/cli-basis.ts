/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：在租户事务中锁定被选原件，分开核对章节版本、文件引用与工作稿版本。
 */

import type { TenantDb } from "../db/transaction.ts";
import type { ChapterRecord } from "../domain/records.ts";
import { DomainError } from "../errors.ts";
import type { CliGrantInput, CliTarget } from "../repositories/cli-repository.ts";

function changed(): never {
  throw new DomainError("cli.basis_changed");
}

export async function lockCliBasis(tx: TenantDb, input: CliGrantInput): Promise<CliTarget | null> {
  // 以固定顺序锁定各章，避免把作者勾选的先后顺序变成数据库的加锁顺序。
  const ids = new Set(
    input.materials.filter((m) => m.kind === "draft" || m.kind === "chapter").map((m) => m.id)
  );
  if (input.chapterId !== null) ids.add(input.chapterId);
  const chapters = new Map<string, ChapterRecord>();
  for (const id of [...ids].sort()) {
    const chapter = await tx.chapters.lockChapterForDraftWrite(id);
    if (chapter?.projectId !== input.projectId || chapter.deletedAt !== null)
      throw new DomainError("cli.resource_not_found");
    chapters.set(id, chapter);
  }
  for (const m of [...input.materials].sort((a, b) => a.id.localeCompare(b.id))) {
    if (m.kind === "outline" || m.kind === "rule") {
      const row =
        m.kind === "outline"
          ? await tx.outlines.lockActiveById(m.id)
          : await tx.rules.lockRuleForReviewBasis(m.id);
      if (row?.projectId !== input.projectId || row.deletedAt !== null)
        throw new DomainError("cli.resource_not_found");
      if (row.revision !== m.revision) changed();
      continue;
    }
    const chapter = chapters.get(m.id);
    if (!chapter) changed();
    if (m.kind === "draft") {
      if (chapter.draftRevision !== m.revision || chapter.draftContentTemp === null) changed();
    } else if (chapter.revision !== m.revision || chapter.gitRef === null) changed();
  }
  if (input.chapterId === null) return null;
  const target = chapters.get(input.chapterId);
  if (!target) changed();
  return {
    revision: target.revision,
    gitRef: target.gitRef,
    draftRevision: target.draftRevision,
    hasDraft: target.draftContentTemp !== null
  };
}
