/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：按原章和实际选区采纳候选，原稿、选用的建议及工作稿在同一事务生效。
 */

import { z } from "zod";
import {
  createUuidV7,
  DRAFT_CODE_POINT_LIMIT,
  DRAFT_REQUEST_BYTES,
  utf16Range,
  type TextRange
} from "@narrative-maestro/shared";
import type { CommandContext, RequestContext, TenantContext } from "../context.ts";
import type { IdempotentOutcome, TenantDb } from "../db/transaction.ts";
import type { SaveDraftCommand } from "../domain/commands.ts";
import type { ChapterRecord } from "../domain/records.ts";
import { DomainError } from "../errors.ts";
import { readReceived, requireReceived } from "./cli-contribution.ts";
import type { AdoptionSource } from "../repositories/material-repository.ts";
import type { DraftSaveResult } from "../repositories/chapter-repository.ts";
import { checkDraftBasis, lockEditableChapter, saveLockedDraft } from "./chapter-draft.ts";
import { requireVisibleChapter } from "./chapter-service-support.ts";
import type { ChapterVersionContent } from "./chapter-version-read.ts";
import type { ContentSafetyService } from "./content-safety-service.ts";
import { sha256Hex } from "./content-hash.ts";
import type { HistoryDeps } from "./material-history.ts";
import { manuscriptCopy } from "./material-snapshot.ts";
import { computeRequestHash } from "./request-hash.ts";
import { readWriting } from "./writing-query.ts";

export type AdoptDraftCommand = AdoptionSource &
  Readonly<Omit<SaveDraftCommand, "draftContentTemp" | "adoptCurrentBase">> & {
    readonly baseSha256: string;
    readonly action: "insert" | "replace";
    readonly source: TextRange;
    readonly target: TextRange;
    readonly compared: boolean;
  };
export interface AdoptionReceipt {
  readonly adoptionId: string;
  readonly beforeVersionId: string;
  readonly draft: DraftSaveResult;
}
export interface AdoptionDeps extends HistoryDeps {
  readonly contentSafetyService: ContentSafetyService;
  readonly toAdoptionSnapshot: (result: AdoptionReceipt) => unknown;
}
export interface AdoptionMethods {
  adoptDraft(
    ctx: TenantContext,
    request: RequestContext,
    command: AdoptDraftCommand,
    opts: CommandContext
  ): Promise<IdempotentOutcome<AdoptionReceipt>>;
}

function stale(): never {
  throw new DomainError("director.proposal_stale");
}

async function visible(tx: TenantDb, ctx: TenantContext, cmd: AdoptDraftCommand): Promise<ChapterRecord> {
  const chapter = await requireVisibleChapter(tx, cmd.chapterId);
  const projectId = chapter.projectId;
  if (
    (await tx.materials.lockCatalog(projectId, "share")) === null ||
    !(await tx.tenantMembers.isCurrentTenantMember(ctx.userId))
  )
    throw new DomainError("chapter.not_found", { params: { chapter_id: cmd.chapterId } });
  if (cmd.cliContributionId !== undefined) {
    await requireReceived(tx, projectId, cmd.cliContributionId, chapter.id);
    return chapter;
  }
  const candidate = await tx.writingAttempts.find({ id: cmd.writingId, projectId });
  if (
    candidate?.chapterId !== chapter.id ||
    candidate.userId !== ctx.userId ||
    candidate.tenantId !== ctx.tenantId
  )
    throw new DomainError("director.writing_not_found");
  return chapter;
}

// 仅在确实没有工作稿且依据吻合时取正式文件，不在持锁事务内等待 Gitea。
async function originalFile(
  deps: AdoptionDeps,
  ctx: TenantContext,
  cmd: AdoptDraftCommand,
  current: ChapterRecord
): Promise<ChapterVersionContent | null> {
  if (
    current.draftContentTemp !== null ||
    current.draftRevision !== cmd.expectedDraftRevision ||
    current.revision !== cmd.expectedRevision ||
    current.gitRef !== cmd.expectedBaseGitRef ||
    !current.gitRef ||
    !current.currentVersionId
  )
    return null;
  return deps.chapterService.getVersion(ctx, current.id, current.gitRef);
}

function originalText(current: ChapterRecord, file: ChapterVersionContent | null): string {
  if (current.draftContentTemp !== null) return current.draftContentTemp;
  if (current.gitRef === null && current.currentVersionId === null) return "";
  if (
    file?.version.id !== current.currentVersionId ||
    file.version.gitRef !== current.gitRef ||
    file.version.chapterId !== current.id ||
    file.version.tenantId !== current.tenantId ||
    file.version.projectId !== current.projectId
  )
    stale();
  return file.content;
}

async function writingCandidate(
  tx: TenantDb,
  ctx: TenantContext,
  deps: AdoptionDeps,
  chapter: ChapterRecord,
  writingId: string
) {
  const proposal = await readWriting(
    tx,
    ctx,
    { id: writingId, projectId: chapter.projectId },
    { writingSources: deps, contentSafetyService: deps.contentSafetyService },
    "delivery"
  );
  if (proposal.chapterId !== chapter.id) throw new DomainError("director.writing_not_found");
  if (proposal.usageMode !== "apply") stale();
  return {
    text: proposal.text,
    appendOnly: proposal.action === "continue",
    selection: proposal.action === "rewrite" ? proposal.basis.workspace.selection : null
  };
}

function selected(
  cmd: AdoptDraftCommand,
  text: string,
  proposal: {
    readonly text: string;
    readonly appendOnly?: boolean;
    readonly selection?: TextRange | null | undefined;
  }
) {
  const { source, target, action } = cmd;
  if (sha256Hex(text) !== cmd.baseSha256) stale();
  const total = z.util.codePointLength(text);
  const from = utf16Range(proposal.text, source),
    to = utf16Range(text, target);
  const whole = target.start === 0 && target.end === total;
  if (!from || !to || source.start >= source.end || (whole && !cmd.compared)) stale();
  if (action === "insert" ? target.start !== target.end : target.start === target.end && !whole) stale();
  const selection = proposal.selection;
  if (proposal.appendOnly) {
    if (action !== "insert" || target.start !== total) stale();
  } else if (
    selection &&
    (action !== "replace" || selection.start !== target.start || selection.end !== target.end)
  )
    stale();

  const length = source.end - source.start;
  if (total > DRAFT_CODE_POINT_LIMIT || total - target.end + target.start + length > DRAFT_CODE_POINT_LIMIT)
    throw new DomainError("request.validation_failed", { params: { field: "draft_content_temp" } });
  const content = text.slice(0, to.start) + proposal.text.slice(from.start, from.end) + text.slice(to.end);
  if (Buffer.byteLength(JSON.stringify(content), "utf8") > DRAFT_REQUEST_BYTES)
    throw new DomainError("request.body_too_large", { params: { max_bytes: DRAFT_REQUEST_BYTES } });
  return content;
}

export function createDraftAdoptions(deps: AdoptionDeps): AdoptionMethods {
  return {
    async adoptDraft(ctx, request, cmd, opts) {
      if (opts.operationType !== "chapter.draft.adopt")
        throw new DomainError("request.invalid_idempotency_key");
      // 键命中也要检查作者和目标。过期的依据不得拦截原回执，重放不再取文件。
      const before = await deps.withTenantTransaction(ctx, (tx) => visible(tx, ctx, cmd));
      return deps.withIdempotentUnitOfWork<AdoptionReceipt, ChapterVersionContent | null>(
        ctx,
        {
          ...opts,
          requestHash: computeRequestHash(opts.operationType, cmd),
          successStatus: 201,
          resourceType: "draft_adoption",
          resourceIdOf: (r) => r.adoptionId,
          toSnapshot: deps.toAdoptionSnapshot,
          externalEffect: () => originalFile(deps, ctx, cmd, before)
        },
        async (tx, file) => {
          if (
            (await tx.materials.lockCatalog(before.projectId, "update")) === null ||
            !(await tx.materials.lockAdoptionOwner())
          )
            throw new DomainError("chapter.not_found", { params: { chapter_id: cmd.chapterId } });
          // 外部建议可能同时依据多章。先按统一顺序锁定所选材料，再按草稿保存顺序报告冲突。
          const external =
            cmd.cliContributionId !== undefined
              ? await readReceived(tx, before.projectId, cmd.cliContributionId, cmd.chapterId)
              : null;
          const current = await lockEditableChapter(tx, ctx, cmd.chapterId);
          if (current.projectId !== before.projectId) stale();
          await checkDraftBasis(deps, tx, ctx, current, cmd);
          if (external?.stale) stale();
          const proposal =
            external ?? (await writingCandidate(tx, ctx, deps, current, cmd.writingId ?? stale()));
          const content = selected(cmd, originalText(current, file), proposal);
          const prior = await tx.materials.retain({
            ...ctx,
            ...manuscriptCopy(current),
            operation: "before_replace",
            traceId: request.traceId,
            name: null
          });
          const draft = await saveLockedDraft(
            tx,
            ctx,
            current,
            {
              chapterId: current.id,
              expectedRevision: current.revision,
              expectedBaseGitRef: current.gitRef,
              expectedDraftRevision: current.draftRevision,
              draftSessionId: cmd.draftSessionId,
              draftContentTemp: content
            },
            null
          );
          const adoptionId = createUuidV7();
          await tx.materials.recordAdoption({
            tenantId: ctx.tenantId,
            userId: ctx.userId,
            id: adoptionId,
            chapterId: current.id,
            projectId: current.projectId,
            ...(cmd.writingId !== undefined
              ? { writingId: cmd.writingId }
              : { cliContributionId: cmd.cliContributionId }),
            beforeVersionId: prior.id,
            draftRevision: current.draftRevision,
            resultRevision: draft.draftRevision,
            chapterRevision: current.revision
          });
          return { adoptionId, beforeVersionId: prior.id, draft };
        }
      );
    }
  };
}
