/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：核验 Writer 终态并从正式查询取得权威正文，隔离预览、重放和后续审核。
 */

import {
  GitRefSchema,
  WriterSseChunkSchema,
  findWriterTerminalUsageViolation,
  type ChapterResource,
  type WriterStreamErrorCode
} from "@narrative-maestro/shared";
import type { QueryClient } from "@tanstack/react-query";
import {
  invalidateChapterDetails,
  invalidateChapterList,
  isInterruptedQuery,
  invalidateChapterVersionList
} from "../../api/query-cache.ts";
import { subscribeSessionQueryClientRetirement } from "../../api/session-query-client.ts";
import {
  ChapterReadBehindError,
  isTemporaryChapterReadFailure,
  readCurrentChapterDetail,
  readFreshChapterDetail
} from "../chapters/use-chapter-detail.ts";
import { requireWriterOperation } from "./action.ts";
import type { WriterTerminal } from "./attempt.ts";
import { runWriterWindow } from "./window.ts";

interface Success {
  readonly status: "succeeded";
  readonly revision: number;
  readonly gitRef: string;
}
interface Failure {
  readonly status: "failed" | "cancelled";
  readonly errorCode: WriterStreamErrorCode | null;
}
type Confirmed = ({ readonly kind: "durable" } | ({ readonly kind: "failed" } & Failure)) & {
  readonly chapter: Readonly<ChapterResource>;
};

export type WriterSettlement = Confirmed | { readonly kind: "outcome_unknown"; readonly cause: unknown };

export class WriterSettlementError extends Error {
  override readonly name = "WriterSettlementError";
  constructor(readonly reason: "identity" | "revision" | "git" | "review") {
    super(`生成结果无法与权威章节核对（${reason}）`);
  }
}

function verifyTerminal({ operation, taskId, state, effects }: WriterTerminal): Success | Failure {
  requireWriterOperation(operation);
  const parsed = WriterSseChunkSchema.safeParse(state.terminal);
  if (!parsed.success || parsed.data.type !== "done" || state.reception !== "terminal_received")
    throw new WriterSettlementError("identity");
  const { payload, task_id, trace_id } = parsed.data;
  if (
    task_id.toLowerCase() !== taskId ||
    trace_id.toLowerCase() !== operation.identity.traceId ||
    payload.chapter_id?.toLowerCase() !== operation.chapterId
  )
    throw new WriterSettlementError("identity");
  const refetch = effects.filter((effect) => effect.type === "refetch_durable_chapter");
  if (payload.completion_status !== "succeeded") {
    if (
      state.status !== payload.completion_status ||
      state.preview.disposition !== "discarded" ||
      refetch.length !== 0
    )
      throw new WriterSettlementError("identity");
    return { status: payload.completion_status, errorCode: state.streamError?.payload.error_code ?? null };
  }
  // 短重放已经由 reducer 校验时序。再次核对所消费的终态、计量标识与唯一 refetch 指令。
  if (
    state.status !== "completed" ||
    state.preview.disposition !== "durable_refetch_required" ||
    refetch.length !== 1 ||
    refetch[0]?.terminal !== state.terminal ||
    !payload.event_id ||
    findWriterTerminalUsageViolation({
      terminal: payload,
      observedUsage: state.usageJournal.map((item) => item.payload),
      deliveryMode: state.usageJournal.length === 0 ? "terminal_replay" : "live"
    }) !== null
  )
    throw new WriterSettlementError("identity");
  if (payload.chapter_revision === undefined || payload.chapter_revision <= operation.body.chapter_revision)
    throw new WriterSettlementError("revision");
  const git = GitRefSchema.safeParse(payload.git_ref);
  if (!git.success) throw new WriterSettlementError("git");
  return { status: "succeeded", revision: payload.chapter_revision, gitRef: git.data };
}

function verifyCurrent(chapter: Readonly<ChapterResource>, done: Success): void {
  if (chapter.revision < done.revision) throw new ChapterReadBehindError("当前章节尚未读到生成版本");
  if (chapter.revision === done.revision) {
    if (chapter.git_ref !== done.gitRef) throw new WriterSettlementError("git");
    const review = chapter.auto_review;
    if (
      chapter.status !== "REVIEWING" ||
      !review ||
      review.status === "legacy_unresolved" ||
      review.source !== "writer_generated"
    )
      throw new WriterSettlementError("review");
  }
  if (chapter.status === "USER_REVIEW" && chapter.latest_review?.reviewed_git_ref !== chapter.git_ref)
    throw new WriterSettlementError("review");
}

function canRepeatRead(error: unknown): boolean {
  return isTemporaryChapterReadFailure(error) || isInterruptedQuery(error);
}

async function refreshAfterWriter(
  client: QueryClient,
  terminal: WriterTerminal,
  success: boolean,
  signal: AbortSignal
): Promise<void> {
  const { chapterId, projectId } = terminal.operation;
  const updates: Promise<unknown>[] = [invalidateChapterList(client, projectId, signal)];
  if (success)
    updates.push(
      invalidateChapterDetails(client, chapterId, signal),
      invalidateChapterVersionList(client, chapterId, signal)
    );
  else updates.push(readFreshChapterDetail(client, terminal.operation, false, signal));
  const results = await Promise.allSettled(updates);
  signal.throwIfAborted();
  const errors = results
    .filter((result) => result.status === "rejected")
    .map((result): unknown => result.reason);
  if (errors.length > 0) throw errors.find((error) => !canRepeatRead(error)) ?? errors[0];
}
/** 只把权威 GET 交给界面。即使窗口耗尽，继续时也只能重读同一终态，不再生成。 */
export async function settleWriter(
  client: QueryClient,
  terminal: WriterTerminal,
  owner: AbortSignal
): Promise<WriterSettlement> {
  const done = verifyTerminal(terminal);
  const { operation } = terminal;
  const retired = new AbortController();
  const stop = subscribeSessionQueryClientRetirement(client, () => {
    retired.abort();
  });
  const lifetime = AbortSignal.any([owner, retired.signal]);
  let invalidated = false;
  let cause: unknown;
  try {
    const settled = await runWriterWindow<Confirmed>(lifetime, async (signal) => {
      try {
        const first = !invalidated;
        if (first) {
          await refreshAfterWriter(client, terminal, done.status === "succeeded", signal);
          signal.throwIfAborted();
          invalidated = true;
        }
        if (done.status !== "succeeded") {
          const chapter =
            readCurrentChapterDetail(client, operation, false) ??
            (await readFreshChapterDetail(client, operation, false, signal));
          return { kind: "failed", chapter, ...done };
        }
        // 已挂载的正文观察者可在根失效时完成本轮 GET，不重复发起一次读取。
        const current = first ? readCurrentChapterDetail(client, operation, true) : undefined;
        const chapter = current ?? (await readFreshChapterDetail(client, operation, true, signal));
        verifyCurrent(chapter, done);
        // 页面可能只观察元数据，也可能两种模式各自先返回。较早的摘要不能让旧生成入口重新可用。
        let metadata = readCurrentChapterDetail(client, operation, false);
        if (metadata && metadata.revision < chapter.revision) {
          invalidated = false;
          metadata = await readFreshChapterDetail(client, operation, false, signal);
          invalidated = true;
        }
        if (metadata) {
          verifyCurrent(metadata, done);
          if (metadata.revision > chapter.revision)
            throw new ChapterReadBehindError("权威正文尚未追上章节版本");
          if (metadata.git_ref !== chapter.git_ref) throw new WriterSettlementError("git");
        }
        return { kind: "durable", chapter };
      } catch (error) {
        signal.throwIfAborted();
        if (!canRepeatRead(error)) throw error;
        cause = error;
        return undefined;
      }
    });
    lifetime.throwIfAborted();
    if (!settled) {
      if (cause instanceof ChapterReadBehindError) throw new WriterSettlementError("revision");
      return { kind: "outcome_unknown", cause };
    }
    if (readCurrentChapterDetail(client, operation, settled.kind === "durable") !== settled.chapter)
      return { kind: "outcome_unknown", cause: new Error("读取结果已被更新，需要重新确认") };
    return settled;
  } finally {
    stop();
  }
}
