/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：管理显式审核决定的持锁确认、同键对账和权威重读。
 */

import { ReviewDecisionSchema, type ReviewDecision } from "@narrative-maestro/shared";
import type { QueryClient } from "@tanstack/react-query";
import { captureChapterFailure } from "../chapters/chapter-request.ts";
import {
  classifyIdempotentWriteFailure,
  waitForOperation,
  waitForWriteOperation,
  WriteDispatch
} from "../../api/operation-utils.ts";
import { withQueryReadTimeout } from "../../api/query-cache.ts";
import { qk } from "../../api/query-keys.ts";
import { subscribeSessionQueryClientRetirement } from "../../api/session-query-client.ts";
import { refreshChapterAfterWrite, retireChapterWrite } from "../chapters/refresh-after-write.ts";
import { readFreshChapterDetail, type ChapterRoute } from "../chapters/use-chapter-detail.ts";
import { holdsChapter, waitForChapterWrite, type ChapterWriteLease } from "../chapters/write-access.ts";
import { freezeDecision, sendDecision, type DecisionOperation } from "./decision-api.ts";
import {
  rereadForDecision,
  ReviewChangedError,
  sameReviewRead,
  type ReviewAccess,
  type ReviewDraft,
  type ReviewPair
} from "./decision-authority.ts";

export interface DecisionChoice {
  readonly kind: "ready";
  readonly pair: ReviewPair;
  readonly draft: string | null;
  readonly selection: ReviewDecision | null;
}

interface UnknownDecision {
  readonly kind: "outcome_unknown";
  readonly operation: DecisionOperation;
  readonly error: unknown;
  readonly readError?: unknown;
}
interface KnownResult {
  readonly operation: DecisionOperation;
  readonly outcome: "confirmed" | "stale";
  readonly error?: unknown;
}
interface RefreshFailure {
  readonly kind: "refresh_failed";
  readonly result: KnownResult;
  readonly error: unknown;
}

export type DecisionState =
  | { readonly kind: "idle" | "checking" | "busy" | "unsafe" }
  | { readonly kind: "rejected" | "changed"; readonly error: unknown }
  | DecisionChoice
  | { readonly kind: "sending" | "checking_result" | "refreshing"; readonly operation: DecisionOperation }
  | UnknownDecision
  | RefreshFailure
  | { readonly kind: "succeeded"; readonly operation: DecisionOperation };

export type DecisionActions =
  | { readonly kind: "none" }
  | { readonly kind: "acquire"; readonly pair: ReviewPair }
  | {
      readonly kind: "choose";
      readonly choice: DecisionChoice;
      readonly decisions: readonly ReviewDecision[];
      readonly canConfirm: boolean;
    }
  | { readonly kind: "continue"; readonly previous: UnknownDecision }
  | { readonly kind: "refresh"; readonly previous: RefreshFailure };

const DECISIONS = Object.freeze([...ReviewDecisionSchema.options]);

/** 建议不参与可选动作。换版后只允许原操作对账，不用新报告推导旧操作的结果。 */
export function decisionActions(state: DecisionState, current: ReviewPair | null): DecisionActions {
  switch (state.kind) {
    case "outcome_unknown":
      return { kind: "continue", previous: state };
    case "refresh_failed":
      return { kind: "refresh", previous: state };
    case "ready":
      return state.pair.content === current?.content && state.pair.metadata === current.metadata
        ? { kind: "choose", choice: state, decisions: DECISIONS, canConfirm: state.selection !== null }
        : { kind: "none" };
    case "checking":
    case "checking_result":
    case "sending":
    case "refreshing":
      return { kind: "none" };
    case "idle":
    case "busy":
    case "changed":
    case "unsafe":
    case "succeeded":
    case "rejected":
      return current ? { kind: "acquire", pair: current } : { kind: "none" };
  }
}

interface Authority {
  readonly lease: ChapterWriteLease;
  readonly pair: ReviewPair;
  readonly draft: Extract<ReviewDraft, { kind: "protected" }>;
  readonly stop: () => void;
  changed: boolean;
}
const FINAL_ERRORS = [
  "chapter.revision_conflict",
  "chapter.invalid_transition",
  "review.report_not_found",
  "review.report_stale",
  "chapter.not_found"
] as const;

export class ReviewDecisionController {
  readonly #owner = new AbortController();
  readonly #stopSession: () => void;
  #state: DecisionState = Object.freeze({ kind: "idle" });
  #authority: Authority | undefined;
  #unresolved: DecisionOperation | undefined;
  #sending: { dispatch: WriteDispatch; operation: DecisionOperation } | undefined;

  constructor(
    private readonly client: QueryClient,
    private readonly route: ChapterRoute,
    private readonly access: ReviewAccess,
    private readonly publish: (state: DecisionState) => void
  ) {
    this.#stopSession = subscribeSessionQueryClientRetirement(client, () => {
      this.#dispose();
    });
  }

  get state(): DecisionState {
    return this.#state;
  }

  #show(state: DecisionState): void {
    if (this.#owner.signal.aborted) return;
    this.#state = Object.freeze(state);
    this.publish(this.#state);
  }

  #release(): void {
    const held = this.#authority;
    this.#authority = undefined;
    held?.stop();
    held?.lease.release();
  }

  dispose(): void {
    this.#stopSession();
    this.#dispose();
  }

  #dispose(): void {
    if (this.#owner.signal.aborted) return;
    this.#owner.abort();
    this.#release();
    const pending =
      this.#unresolved ?? (this.#sending?.dispatch.mayHaveWritten ? this.#sending.operation : undefined);
    if (pending) retireChapterWrite(this.client, pending);
    this.#state = { kind: "idle" };
  }

  async #acquire(signal: AbortSignal): Promise<ChapterWriteLease | null> {
    const lease = await waitForChapterWrite((owner) => this.access.acquire(owner), signal);
    if (signal.aborted || (lease && !holdsChapter(lease, this.route))) {
      lease?.release();
      throw new ReviewChangedError();
    }
    return lease;
  }

  #require(held: Authority): void {
    if (
      held !== this.#authority ||
      held.changed ||
      !holdsChapter(held.lease, this.route) ||
      !held.draft.isCurrent() ||
      !sameReviewRead(this.client, this.route, held.pair)
    )
      throw new ReviewChangedError();
  }

  #accept(lease: ChapterWriteLease, pair: ReviewPair, draft: Authority["draft"]): void {
    const cache = this.client.getQueryCache();
    const queries = cache.findAll({ queryKey: qk.chapterRoot(this.route.chapterId) });
    // 即使后台读取被取消并回滚到旧对象，也不能复活已经撤销的确认。
    const changed = (): void => {
      if (this.#authority !== held) return;
      held.changed = true;
      if (this.#state.kind === "ready") {
        this.#release();
        this.#show({ kind: "changed", error: new ReviewChangedError() });
      }
    };
    const stop = cache.subscribe((event) => {
      if (
        (event.type === "updated" || event.type === "removed") &&
        queries.some((query) => query === event.query)
      )
        changed();
    });
    const held: Authority = {
      pair,
      lease,
      draft,
      changed: false,
      stop: () => {
        stop();
        lease.signal.removeEventListener("abort", changed);
      }
    };
    this.#authority = held;
    lease.signal.addEventListener("abort", changed, { once: true });
    this.#show({ kind: "ready", pair, draft: draft.markdown, selection: null });
  }

  /** 明确申请后才短期持锁。展示报告、查看正文都不占用写资格。 */
  async prepare(expected: ReviewPair): Promise<void> {
    if (this.#owner.signal.aborted || decisionActions(this.#state, expected).kind !== "acquire") return;
    this.#show({ kind: "checking" });
    try {
      await withQueryReadTimeout(this.#owner.signal, async (signal) => {
        if (!sameReviewRead(this.client, this.route, expected)) throw new ReviewChangedError();
        const lease = await this.#acquire(signal);
        if (!lease) {
          this.#show({ kind: "busy" });
          return;
        }
        let retained = false;
        try {
          const active = AbortSignal.any([signal, lease.signal]);
          const pair = await rereadForDecision(this.client, this.route, expected, active);
          const draft = await waitForOperation(this.access.readDraft(lease, pair.metadata, active), active);
          active.throwIfAborted();
          if (!sameReviewRead(this.client, this.route, pair) || !holdsChapter(lease, this.route))
            throw new ReviewChangedError();
          if (
            draft.kind === "unsafe" ||
            !draft.isCurrent() ||
            (pair.metadata.has_unpublished_draft && draft.markdown === null)
          ) {
            this.#show({ kind: "unsafe" });
            return;
          }
          retained = true;
          this.#accept(lease, pair, draft);
        } finally {
          if (!retained) lease.release();
        }
      });
    } catch (error) {
      this.#show({ kind: error instanceof ReviewChangedError ? "changed" : "rejected", error });
    }
  }

  cancel(choice: DecisionChoice): void {
    if (this.#state !== choice) return;
    this.#release();
    this.#show({ kind: "idle" });
  }

  select(choice: DecisionChoice, decision: ReviewDecision): void {
    if (this.#state !== choice || !this.#authority) return;
    try {
      this.#require(this.#authority);
      this.#show({ ...choice, selection: ReviewDecisionSchema.parse(decision) });
    } catch (error) {
      this.#release();
      this.#show({ kind: "changed", error });
    }
  }

  /** 只接收本次选择的原对象。旧回调不能把上次选择套用到另一份合法报告。 */
  async confirm(choice: DecisionChoice): Promise<void> {
    const held = this.#authority;
    if (!held || this.#state !== choice || !choice.selection) return;
    let operation: DecisionOperation;
    try {
      this.#require(held);
      operation = freezeDecision(held.pair.target, choice.selection);
    } catch (error) {
      this.#release();
      this.#show({ kind: "changed", error });
      return;
    }
    await this.#send(operation, held.lease, held);
  }

  async continue(previous: UnknownDecision): Promise<void> {
    if (this.#state !== previous || this.#owner.signal.aborted) return;
    const { operation } = previous;
    this.#show({ kind: "checking_result", operation });
    let lease: ChapterWriteLease | null = null;
    try {
      lease = await withQueryReadTimeout(this.#owner.signal, (signal) => this.#acquire(signal));
      if (!lease) throw new Error("这章还在编辑中。请先退出编辑，再查看审核决定。");
      // 接手后重读权限。其它页面可能已经推进状态，不以新报告重建请求。
      await withQueryReadTimeout(AbortSignal.any([this.#owner.signal, lease.signal]), (signal) =>
        readFreshChapterDetail(this.client, this.route, false, signal, "once", operation.identity.traceId)
      );
    } catch (error) {
      lease?.release();
      this.#show({ ...previous, readError: error });
      return;
    }
    await this.#send(operation, lease);
  }

  async #send(operation: DecisionOperation, lease: ChapterWriteLease, first?: Authority): Promise<void> {
    try {
      const result = await this.#submit(operation, lease, first);
      if (result) await this.#refresh(result);
    } finally {
      // 归还借用会恢复草稿倒计时。首发和同键重放都须等写后核对结束，避免自动保存取消详情读取。
      if (first) this.#release();
      else lease.release();
    }
  }

  async #submit(
    operation: DecisionOperation,
    lease: ChapterWriteLease,
    first?: Authority
  ): Promise<KnownResult | undefined> {
    const report = captureChapterFailure(this.client, this.route.chapterId);
    const dispatch = new WriteDispatch();
    const check = (): void => {
      if (!holdsChapter(lease, this.route)) throw new ReviewChangedError();
      if (first) this.#require(first);
    };
    this.#sending = { dispatch, operation };
    this.#show({ kind: "sending", operation });
    try {
      await waitForWriteOperation(
        (signal, guard) => sendDecision(operation, signal, guard),
        AbortSignal.any([this.#owner.signal, lease.signal]),
        check,
        dispatch
      );
      this.#unresolved = operation;
      return { operation, outcome: "confirmed" };
    } catch (error) {
      if (this.#owner.signal.aborted) return;
      report(error);
      const failure = classifyIdempotentWriteFailure(error, !first, FINAL_ERRORS, dispatch);
      if (failure === "rejected") {
        this.#show({ kind: error instanceof ReviewChangedError ? "changed" : "rejected", error });
        return;
      }
      this.#unresolved = operation;
      if (failure === "unknown") {
        this.#show({ kind: "checking_result", operation });
        let readError: unknown;
        try {
          await withQueryReadTimeout(this.#owner.signal, (signal) =>
            readFreshChapterDetail(this.client, this.route, false, signal, "once", operation.identity.traceId)
          );
        } catch (reason) {
          readError = reason;
        }
        // 即使读到了相同终态，也无法证明是本次请求提交的。
        this.#show({ kind: "outcome_unknown", operation, error, readError });
        return;
      }
      return { operation, outcome: "stale", error };
    } finally {
      this.#sending = undefined;
    }
  }

  async retryRefresh(previous: RefreshFailure): Promise<void> {
    if (this.#state === previous) await this.#refresh(previous.result);
  }

  async #refresh(result: KnownResult): Promise<void> {
    const { operation } = result;
    this.#show({ kind: "refreshing", operation });
    try {
      const current = await refreshChapterAfterWrite(
        this.client,
        this.route,
        this.#owner.signal,
        operation.identity.traceId
      );
      if (
        result.outcome === "confirmed" &&
        (current.revision <= operation.revision ||
          (current.revision === operation.revision + 1 &&
            (current.status !== operation.body.decision ||
              current.git_ref !== operation.gitRef ||
              current.latest_review?.id.toLowerCase() !== operation.reportId)))
      )
        throw new ReviewChangedError();
      this.#unresolved = undefined;
      this.#show(
        result.outcome === "confirmed"
          ? { kind: "succeeded", operation }
          : { kind: "changed", error: result.error }
      );
    } catch (error) {
      this.#show({ kind: "refresh_failed", result, error });
    }
  }
}
