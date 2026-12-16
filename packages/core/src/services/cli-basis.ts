/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：在租户事务中锁定被选原件，分开核对章节版本、文件引用与工作稿版本。
 */

import { isDeepStrictEqual } from "node:util";
import {
  CLI_TEXT_LIMIT,
  cliOriginalSize,
  type CliOriginal,
  type CliMaterial
} from "@narrative-maestro/shared";
import type { TenantDb } from "../db/transaction.ts";
import type { ChapterRecord, RuleRecord } from "../domain/records.ts";
import { DomainError } from "../errors.ts";
import type { CliGrantInput, CliGrantRecord, CliTarget } from "../repositories/cli-repository.ts";
import { buildChapterFilePath, callGitea } from "./chapter-service-support.ts";
import type { GitContentStore } from "./git-content-store.ts";

function changed(): never {
  throw new DomainError("cli.basis_changed");
}

type Source =
  | Exclude<CliOriginal, { kind: "chapter" }>
  | (CliMaterial & { kind: "chapter"; gitRef: string; chapterNumber: number });
interface CliBasis {
  readonly target: CliTarget | null;
  readonly sources: readonly Source[];
}

// 只选可读的原文字段。禁止透传 metadata、任意 JSON、意图 ID 和内部提示。
function plan(m: CliMaterial, row: RuleRecord): Source {
  const result: Extract<CliOriginal, { kind: "rule" }> = { ...m, kind: "rule", text: row.detailedOutline };
  for (const key of ["author_note", "perspective", "pov", "tone"] as const) {
    const value = row.writingConstraints[key];
    if (typeof value === "string") result[key] = value;
  }
  for (const key of ["ending", "ending_hook"] as const) {
    const value = row.hookDesign[key];
    if (typeof value === "string") result[key] = value;
  }
  return result;
}

export async function lockCliBasis(tx: TenantDb, input: CliGrantInput): Promise<CliBasis> {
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
  const sources = new Map<CliMaterial, Source>();
  for (const m of [...input.materials].sort(
    (a, b) => a.id.localeCompare(b.id) || a.kind.localeCompare(b.kind)
  )) {
    if (m.kind === "outline" || m.kind === "rule") {
      const row =
        m.kind === "outline"
          ? await tx.outlines.lockActiveById(m.id)
          : await tx.rules.lockRuleForReviewBasis(m.id);
      if (row?.projectId !== input.projectId || row.deletedAt !== null)
        throw new DomainError("cli.resource_not_found");
      if (row.revision !== m.revision) changed();
      sources.set(
        m,
        "body" in row ? { ...m, kind: "outline", title: row.title, text: row.body } : plan(m, row)
      );
      continue;
    }
    const chapter = chapters.get(m.id);
    if (!chapter) changed();
    if (m.kind === "draft") {
      if (chapter.draftRevision !== m.revision || chapter.draftContentTemp === null) changed();
      sources.set(m, { ...m, kind: "draft", text: chapter.draftContentTemp });
    } else {
      if (chapter.revision !== m.revision || chapter.gitRef === null) changed();
      sources.set(m, { ...m, kind: "chapter", chapterNumber: chapter.chapterNumber, gitRef: chapter.gitRef });
    }
  }
  const ordered = input.materials.map((m) => sources.get(m) ?? changed());
  if (input.chapterId === null) return { target: null, sources: ordered };
  const target = chapters.get(input.chapterId);
  if (!target) changed();
  return {
    sources: ordered,
    target: {
      revision: target.revision,
      gitRef: target.gitRef,
      draftRevision: target.draftRevision,
      hasDraft: target.draftContentTemp !== null
    }
  };
}

// 已锁定授权和作品后，查回原登录和实际时限。任何额外的锁等待都可能跨过截止时间。
export async function currentCliGrant(
  tx: TenantDb,
  ref: Pick<CliGrantRecord, "projectId" | "id">
): Promise<CliGrantRecord> {
  const current = await tx.cli.findById(ref.projectId, ref.id);
  if (current?.state !== "active") throw new DomainError("cli.grant_invalid");
  return current;
}

// AFTER 触发器登记操作号可能等待到授权截止时间之后。三类写入共享最后一次核验，失败让整个业务事务回滚。
export async function confirmCliWrite<T>(tx: TenantDb, grant: CliGrantRecord, result: T): Promise<T> {
  await currentCliGrant(tx, grant);
  return result;
}

export async function requireCliBasis(tx: TenantDb, grant: CliGrantRecord): Promise<CliBasis> {
  const basis = await lockCliBasis(tx, grant);
  if (!isDeepStrictEqual(basis.target, grant.target)) changed();
  await currentCliGrant(tx, grant);
  return basis;
}

export async function readCliOriginals(
  store: Pick<GitContentStore, "getFile">,
  repo: string,
  sources: readonly Source[],
  recheck: (lastFile: boolean) => Promise<void>
): Promise<CliOriginal[]> {
  const originals: CliOriginal[] = [];
  let files = sources.filter((m) => m.kind === "chapter").length;
  let remaining = CLI_TEXT_LIMIT;
  for (const source of sources) {
    let original: CliOriginal;
    if (source.kind === "chapter") {
      const { chapterNumber, gitRef, ...identity } = source;
      // 先重新验权，再处理文件内容或失败。撤回后连文件是否存在也不能披露。
      files--;
      const file = await callGitea("cli context getFile", () =>
        store.getFile(repo, buildChapterFilePath(chapterNumber), gitRef)
      ).finally(() => recheck(files === 0));
      if (!file) throw new DomainError("cli.resource_not_found");
      if (file.lastCommitSha !== gitRef) changed();
      original = { ...identity, text: file.content };
    } else original = source;
    remaining -= cliOriginalSize(original);
    if (remaining < 0) throw new DomainError("request.body_too_large");
    originals.push(original);
  }
  return originals;
}
