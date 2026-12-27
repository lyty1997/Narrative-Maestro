/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：从明确选择管理一次回退，分开同键继续、已知失败和只读刷新。
 */

import type { ChapterResource, ChapterVersionContentResource } from "@narrative-maestro/shared";
import type { QueryClient } from "@tanstack/react-query";
import { captureChapterFailure } from "../chapters/chapter-request.ts";
import { readFreshChapterPlan } from "../rules/chapter-plan.ts";
import { ApiError } from "../../api/client.ts";
import {
  classifyIdempotentWriteFailure,
  waitForWriteOperation,
  WriteDispatch
} from "../../api/operation-utils.ts";
import { withQueryReadTimeout } from "../../api/query-cache.ts";
import { retireVersionWrite } from "./refresh-version.ts";
import { subscribeSessionQueryClientRetirement } from "../../api/session-query-client.ts";
import { readFreshChapterDetail, type ChapterRoute } from "../chapters/use-chapter-detail.ts";
import {
  holdsChapter,
  waitForChapterWrite,
  type AcquireChapterWrite,
  type ChapterWriteLease
} from "../chapters/write-access.ts";
import { refreshChapterAfterWrite } from "../chapters/refresh-after-write.ts";
import { freezeRevert, sendRevert, type RevertOperation } from "./revert-api.ts";
import {
  checkedTarget,
  prepareRevert,
  revertFields,
  observeRevertBasis,
  RevertChangedError,
  type RevertProposal
} from "./revert-authority.ts";
import { refreshRevert, type RevertReceipt, type RevertResult } from "./revert-refresh.ts";

type Available =
  | { readonly kind: "idle" | "busy" }
  | { readonly kind: "failed"; readonly error: unknown; readonly readError?: unknown }
  | { readonly kind: "succeeded"; readonly result: RevertResult };
interface Unconfirmed {
  readonly kind: "outcome_unknown";
  readonly operation: RevertOperation;
  readonly error: unknown;
}
interface NotRefreshed {
  readonly kind: "refresh_failed";
  readonly receipt: RevertReceipt;
  readonly error: unknown;
}
export type RevertState =
  | Available
  | RevertProposal
  | Unconfirmed
  | NotRefreshed
  | { readonly kind: "checking" | "sending" | "refreshing" };

export function canStartRevert(state: RevertState): state is Available {
  return (
    state.kind === "idle" || state.kind === "busy" || state.kind === "failed" || state.kind === "succeeded"
  );
}

const finalErrors = [
  "chapter.not_found",
  "chapter.revision_conflict",
  "chapter.invalid_transition",
  "chapter.edit_not_allowed",
  "rule.not_found",
  "rule.revision_conflict",
  "review.intent_requires_review",
  "gitea.version_not_found",
  "content_safety.revert_blocked"
] as const;

interface Held {
  readonly lease: ChapterWriteLease;
  readonly proposal: RevertProposal;
  readonly stop: () => void;
  changed: boolean;
}

export class RevertController {
  readonly #owner = new AbortController();
  readonly #stop: () => void;
  #state: RevertState = Object.freeze({ kind: "idle" });
  #held: Held | undefined;
  #pending: RevertOperation | undefined;
  #attempt: WriteDispatch | undefined;

  constructor(
    private readonly client: QueryClient,
    private readonly route: ChapterRoute,
    private readonly acquire: AcquireChapterWrite,
    private readonly publish: (state: RevertState) => void
  ) {
    this.#stop = subscribeSessionQueryClientRetirement(client, () => {
      this.#dispose();
    });
  }

  get state(): RevertState {
    return this.#state;
  }

  #show(state: RevertState): void {
    if (this.#owner.signal.aborted) return;
    this.#state = Object.freeze(state);
    this.publish(this.#state);
  }

  #release(): void {
    const held = this.#held;
    this.#held = undefined;
    held?.stop();
    held?.lease.release();
  }

  dispose(): void {
    this.#stop();
    this.#dispose();
  }

  #dispose(): void {
    if (this.#owner.signal.aborted) return;
    this.#owner.abort();
    this.#release();
    if (this.#pending && this.#attempt?.mayHaveWritten !== false)
      retireVersionWrite(this.client, this.#pending);
    this.#state = { kind: "idle" };
    this.#pending = undefined;
  }

  async #lock(signal: AbortSignal): Promise<ChapterWriteLease | null> {
    const lease = await waitForChapterWrite(this.acquire, signal);
    if (signal.aborted || (lease && !holdsChapter(lease, this.route))) {
      lease?.release();
      throw new RevertChangedError();
    }
    return lease;
  }

  async open(
    previous: RevertState,
    chapter: Readonly<ChapterResource>,
    shown: Readonly<ChapterVersionContentResource>
  ): Promise<void> {
    if (this.#owner.signal.aborted || this.#state !== previous || !canStartRevert(previous)) return;
    this.#show({ kind: "checking" });
    try {
      const target = checkedTarget(this.client, this.route, chapter, shown);
      await withQueryReadTimeout(this.#owner.signal, async (signal) => {
        const lease = await this.#lock(signal);
        if (!lease) {
          this.#show({ kind: "busy" });
          return;
        }
        try {
          const active = AbortSignal.any([signal, lease.signal]);
          const proposal = await prepareRevert(this.client, this.route, chapter, target, active);
          active.throwIfAborted();
          if (!holdsChapter(lease, this.route)) throw new RevertChangedError();
          revertFields(this.client, this.route, proposal, proposal.policy.defaultSubmit);
          this.#accept(proposal, lease);
        } finally {
          if (this.#held?.lease !== lease) lease.release();
        }
      });
    } catch (error) {
      this.#show({ kind: "failed", error });
    }
  }

  #accept(proposal: RevertProposal, lease: ChapterWriteLease): void {
    const changed = (): void => {
      const held = this.#held;
      if (held?.proposal !== proposal) return;
      held.changed = true;
      if (this.#state === proposal) {
        this.#release();
        this.#show({ kind: "failed", error: new RevertChangedError() });
      }
    };
    const stop = observeRevertBasis(this.client, this.route, proposal, changed);
    lease.signal.addEventListener("abort", changed, { once: true });
    this.#held = {
      lease,
      proposal,
      changed: false,
      stop: () => {
        stop();
        lease.signal.removeEventListener("abort", changed);
      }
    };
    this.#show(proposal);
  }

  cancel(proposal: RevertProposal): void {
    if (this.#state !== proposal) return;
    this.#release();
    this.#show({ kind: "idle" });
  }

  async confirm(proposal: RevertProposal, subject: string, submit: boolean): Promise<void> {
    const held = this.#held;
    if (this.#state !== proposal || held?.proposal !== proposal) return;
    let operation: RevertOperation;
    try {
      if (held.changed || !holdsChapter(held.lease, this.route)) throw new RevertChangedError();
      const fields = revertFields(this.client, this.route, proposal, submit);
      operation = freezeRevert(this.route, proposal, subject, fields);
    } catch (error) {
      this.#release();
      this.#show({ kind: "failed", error });
      return;
    }
    await this.#send(operation, held.lease, held);
  }

  async resume(previous: Unconfirmed): Promise<void> {
    if (this.#owner.signal.aborted || this.#state !== previous) return;
    this.#show({ kind: "checking" });
    let lease: ChapterWriteLease | null = null;
    try {
      lease = await withQueryReadTimeout(this.#owner.signal, (signal) => this.#lock(signal));
      if (!lease) throw new RevertChangedError("这章还在编辑中。退出编辑后，可以继续查看恢复结果。");
      // 只重读当前权限。结果未明期间章节可能已经推进，不能用新状态重建原请求。
      await withQueryReadTimeout(AbortSignal.any([this.#owner.signal, lease.signal]), (signal) =>
        readFreshChapterDetail(
          this.client,
          this.route,
          false,
          signal,
          "once",
          previous.operation.identity.traceId
        )
      );
    } catch (error) {
      lease?.release();
      this.#show({ ...previous, error });
      return;
    }
    await this.#send(previous.operation, lease);
  }

  async #send(operation: RevertOperation, lease: ChapterWriteLease, held?: Held): Promise<void> {
    const report = captureChapterFailure(this.client, this.route.chapterId);
    const dispatch = new WriteDispatch();
    this.#pending = operation;
    // 继续核对时原请求可能已生效。只有首次确定尚未出站，离页才可保留已有读取证明。
    this.#attempt = held ? dispatch : undefined;
    this.#show({ kind: "sending" });
    const check = (): void => {
      if (!holdsChapter(lease, this.route)) throw new RevertChangedError();
      if (held) {
        if (held.changed || this.#held !== held) throw new RevertChangedError();
        revertFields(this.client, this.route, held.proposal, operation.body.submit_for_review);
      }
    };
    try {
      const version = await waitForWriteOperation(
        (signal, guard) => sendRevert(operation, signal, guard),
        AbortSignal.any([this.#owner.signal, lease.signal]),
        check,
        dispatch
      );
      // 借用的编辑权覆盖写后读回。过早归还会让到期的自动保存抢占这轮章节和草稿读取。
      await this.#refresh(Object.freeze({ operation, version }));
    } catch (error) {
      if (this.#owner.signal.aborted) return;
      report(error);
      const failure = classifyIdempotentWriteFailure(error, !held, finalErrors, dispatch);
      if (failure === "unknown") {
        this.#show({ kind: "outcome_unknown", operation, error });
        return;
      }
      this.#pending = undefined;
      const basisChanged =
        error instanceof ApiError &&
        (error.errorCode === "review.intent_requires_review" ||
          error.errorCode === "rule.revision_conflict" ||
          error.errorCode === "rule.not_found");
      if (basisChanged || (error instanceof ApiError && error.errorCode.startsWith("chapter."))) {
        this.#show({ kind: "refreshing" });
        try {
          if (basisChanged) {
            // 回退被拒绝时侧栏仍在原页。核实当前报告与规则，不让无关的草稿缓存失效。
            await withQueryReadTimeout(
              AbortSignal.any([this.#owner.signal, lease.signal]),
              async (signal) => {
                const chapter = await readFreshChapterDetail(
                  this.client,
                  this.route,
                  false,
                  signal,
                  "once",
                  operation.identity.traceId
                );
                await readFreshChapterPlan(this.client, chapter, signal);
              }
            );
          } else {
            await refreshChapterAfterWrite(
              this.client,
              operation,
              this.#owner.signal,
              operation.identity.traceId
            );
          }
        } catch (refreshError) {
          this.#show({ kind: "failed", error, readError: refreshError });
          return;
        }
      }
      this.#show({ kind: "failed", error });
      return;
    } finally {
      this.#attempt = undefined;
      if (held) this.#release();
      else lease.release();
    }
  }

  async retryRead(previous: NotRefreshed): Promise<void> {
    if (this.#state === previous) await this.#refresh(previous.receipt);
  }

  async #refresh(receipt: RevertReceipt): Promise<void> {
    this.#show({ kind: "refreshing" });
    try {
      const result = await refreshRevert(this.client, receipt, this.#owner.signal);
      this.#pending = undefined;
      this.#show({ kind: "succeeded", result });
    } catch (error) {
      this.#show({ kind: "refresh_failed", receipt, error });
    }
  }
}
