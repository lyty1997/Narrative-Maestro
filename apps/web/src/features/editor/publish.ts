/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：串行完成作者确认、强制同步、版本保存与权威读回，隔离未知结果和过期确认。
 */

import { createUuidV7 } from "@narrative-maestro/shared";
import { ApiError } from "../../api/client.ts";
import {
  classifyIdempotentWriteFailure,
  waitForOperation,
  waitForWriteOperation,
  WriteDispatch
} from "../../api/operation-utils.ts";
import { withQueryReadTimeout } from "../../api/query-cache.ts";
import {
  buildReviewSubmissionFields,
  deriveReviewSubmissionPolicy,
  type ReviewSubmissionFields,
  type ReviewSubmissionPolicy
} from "../chapters/review-submission-policy.ts";
import type { DraftHold } from "./draft-hold.ts";
import type { DraftSync } from "./draft-sync.ts";
import { freezePublish, manualSubject, publishMessage, type PublishOperation } from "./publish-api.ts";
import { PublishChangedError, type PublishPorts } from "./publish-authority.ts";
import type { Publication, PublishReceipt } from "./publish-refresh.ts";
import { suggestReview, type PublishSuggestion } from "./publish-suggestion.ts";
import type { EditorSnapshot } from "./startup.ts";
import type { ActiveDraftState, DraftEdit, SavedDraft } from "./sync-state.ts";

export interface PublishProposal {
  readonly kind: "confirming";
  readonly edit: DraftEdit;
  readonly seen: EditorSnapshot;
  readonly policy: ReviewSubmissionPolicy;
  readonly subject: string;
  readonly suggestion: PublishSuggestion;
  readonly initialSubmit: boolean;
}
interface Uncertain {
  readonly kind: "unknown";
  readonly operation: PublishOperation;
  readonly error: unknown;
}
interface Unread {
  readonly kind: "read_failed";
  readonly receipt: PublishReceipt;
  readonly error: unknown;
}

export type PublishState =
  | { readonly kind: "idle" | "preparing" | "flushing" | "checking" | "sending" | "stopped" }
  | PublishProposal
  | Uncertain
  | Unread
  | { readonly kind: "failed"; readonly error: unknown; readonly readError?: unknown }
  | {
      readonly kind: "succeeded";
      readonly publication: Publication;
      readonly backedUp: boolean;
      readonly submitted: boolean;
    };

export function canRequestPublish(state: PublishState): boolean {
  return state.kind === "idle" || state.kind === "failed";
}

const finalErrors = [
  "chapter.not_found",
  "chapter.revision_conflict",
  "chapter.draft_revision_conflict",
  "chapter.git_ref_conflict",
  "chapter.draft_base_conflict",
  "chapter.invalid_transition",
  "chapter.edit_not_allowed",
  "rule.not_found",
  "rule.revision_conflict",
  "review.intent_requires_review",
  "content_safety.blocked"
] as const;

interface Held {
  readonly hold: DraftHold;
  readonly saved: SavedDraft;
  readonly policy: ReviewSubmissionPolicy;
}

export class PublishController {
  readonly #stop = new AbortController();
  readonly #unsubscribe: () => void;
  #state: PublishState = Object.freeze({ kind: "idle" });
  #held: Held | undefined;
  #pending: PublishOperation | undefined;
  #dispatch: WriteDispatch | undefined;

  constructor(
    private readonly sync: DraftSync,
    private readonly update: (state: PublishState) => void,
    private readonly ports: PublishPorts
  ) {
    sync.signal.addEventListener("abort", this.#retire, { once: true });
    this.#unsubscribe = sync.subscribe(() => {
      if (this.#state.kind === "confirming" && !this.active(this.#state))
        this.#show({ kind: "failed", error: new PublishChangedError() });
    });
  }

  get state(): PublishState {
    return this.#state;
  }

  #show(state: PublishState): void {
    if (this.#stop.signal.aborted) return;
    this.#state = Object.freeze(state);
    this.update(this.#state);
  }

  readonly #retire = (): void => {
    this.#show({ kind: "stopped" });
    this.dispose();
  };

  dispose(): void {
    if (this.#stop.signal.aborted) return;
    this.sync.signal.removeEventListener("abort", this.#retire);
    this.#unsubscribe();
    this.#stop.abort();
    if (this.#pending && this.#dispatch?.mayHaveWritten !== false) this.ports.retire(this.#pending);
    this.#pending = undefined;
    this.#held?.hold.block(new PublishChangedError());
    this.#held = undefined;
    this.#state = Object.freeze({ kind: "stopped" });
  }

  active(proposal: PublishProposal): boolean {
    return this.#state === proposal && !this.#stop.signal.aborted && this.sync.canPublish(proposal.edit);
  }

  async #readRule(seen: EditorSnapshot): Promise<void> {
    await withQueryReadTimeout(this.#stop.signal, (signal) =>
      waitForOperation(this.ports.readRule(seen, signal), signal)
    );
  }

  async request(previous: ActiveDraftState): Promise<void> {
    const { edit, snapshot: seen } = previous;
    if (
      !canRequestPublish(this.#state) ||
      this.sync.getSnapshot() !== previous ||
      !edit ||
      !this.sync.canPublish(edit) ||
      seen.published === null
    )
      return;
    this.#show({ kind: "preparing" });
    try {
      await this.#readRule(seen);
      if (!this.sync.canPublish(edit)) throw new PublishChangedError();
      const policy = deriveReviewSubmissionPolicy(this.ports.basis(seen));
      if (!policy.canConfirm) throw new PublishChangedError("暂时无法使用本章安排。请先到「章节安排」查看。");
      const suggestion = Object.freeze(suggestReview(seen.published, edit.content));
      // 已通过的章节即使改动较大，也要作者明确开启可选重审。
      const initialSubmit =
        policy.defaultSubmit || (seen.status === "USER_REVIEW" && suggestion.reason !== null);
      this.#show({
        kind: "confirming",
        edit,
        seen,
        policy,
        subject: manualSubject(new Date()),
        suggestion,
        initialSubmit
      });
    } catch (error) {
      this.#show({ kind: "failed", error });
    }
  }

  cancel(proposal: PublishProposal): void {
    if (this.#state === proposal) this.#show({ kind: "idle" });
  }

  #fields(seen: EditorSnapshot, policy: ReviewSubmissionPolicy, submit: boolean): ReviewSubmissionFields {
    try {
      return buildReviewSubmissionFields(this.ports.basis(seen), policy, submit);
    } catch {
      throw new PublishChangedError();
    }
  }

  async confirm(proposal: PublishProposal, subject: string, submit: boolean): Promise<void> {
    if (this.#state !== proposal) return;
    try {
      if (!this.active(proposal)) throw new PublishChangedError();
      const { edit, seen, policy } = proposal;
      const message = publishMessage(seen.status, subject.trim() || proposal.subject, submit);
      // 在强制写入草稿之前先拒绝本地已知失效的规则和伪造的关闭重审。
      this.#fields(seen, policy, submit);
      this.#show({ kind: "flushing" });
      const saved = await this.sync.force(edit);
      if (this.#stop.signal.aborted) return;
      const state = this.sync.getSnapshot();
      if (!saved || state.kind !== "ready" || !this.sync.current(saved))
        throw new PublishChangedError("还不能确定草稿是否已保存，暂未保存为正式版。");
      const hold = this.sync.hold(state);
      if (!hold) throw new PublishChangedError();
      const held = { hold, saved, policy };
      this.#held = held;
      await this.#readRule(hold.seen);
      if (!hold.active()) return;
      const fields = this.#first(held, submit);
      const operation = freezePublish(saved, message, fields);
      await this.#attempt(held, operation, false);
    } catch (error) {
      if (this.#held) await this.#reject(this.#held, error);
      else this.#show({ kind: "failed", error });
    }
  }

  #first(held: Held, submit: boolean): ReviewSubmissionFields {
    const { hold, policy } = held;
    if (!hold.available() || !hold.current()) throw new PublishChangedError();
    return this.#fields(hold.seen, policy, submit);
  }

  async reconcile(previous: Uncertain): Promise<void> {
    if (this.#state === previous && this.#held?.hold.active())
      await this.#attempt(this.#held, previous.operation, true);
  }
  async recheck(previous: Unread): Promise<void> {
    if (this.#state === previous && this.#held?.hold.active())
      await this.#check(this.#held, previous.receipt);
  }

  async #reject({ hold }: Held, error: unknown, operation?: PublishOperation): Promise<void> {
    if (!hold.active()) return;
    this.#pending = undefined;
    const status = error instanceof ApiError ? error.httpStatus : 0;
    let readError: unknown;
    let fresh: EditorSnapshot | undefined;
    const denied = [401, 403, 404].includes(status);
    if (!denied && (status === 409 || status === 422 || !hold.current())) {
      this.#show({ kind: "checking" });
      try {
        fresh = await hold.reread(this.#stop.signal, operation?.identity.traceId ?? createUuidV7());
        if (status === 422 || (error instanceof ApiError && error.errorCode.startsWith("rule.")))
          await this.#readRule(fresh);
      } catch (cause) {
        readError = cause;
      }
      if (!hold.active()) return;
    }
    this.#held = undefined;
    if (denied || !hold.available()) hold.block(error);
    else if (fresh && !hold.current() && hold.current(fresh)) hold.block(error, fresh);
    else if (!hold.current() || readError) hold.block(error);
    else hold.rejected();
    this.#show({ kind: "failed", error, readError });
  }

  async #attempt(held: Held, operation: PublishOperation, replay: boolean): Promise<void> {
    const { hold } = held;
    const dispatch = new WriteDispatch();
    this.#pending = operation;
    this.#dispatch = replay ? undefined : dispatch;
    this.#show({ kind: "sending" });
    let receipt: PublishReceipt;
    try {
      const version = await waitForWriteOperation(
        (signal, guard) => this.ports.send(operation, signal, guard),
        this.#stop.signal,
        () => {
          if (!hold.available()) throw new PublishChangedError();
          // CSRF 预取或续取之间仍能换版。重放只能带原始请求，不能按新规则重建。
          if (!replay) this.#first(held, operation.body.submit_for_review);
        },
        dispatch
      );
      receipt = Object.freeze({ operation, version });
    } catch (error) {
      if (!hold.active()) return;
      if (classifyIdempotentWriteFailure(error, replay, finalErrors, dispatch) === "unknown")
        this.#show({ kind: "unknown", operation, error });
      else await this.#reject(held, error, operation);
      return;
    }
    if (hold.active()) await this.#check(held, receipt);
  }

  async #check({ hold, saved }: Held, receipt: PublishReceipt): Promise<void> {
    this.#show({ kind: "checking" });
    let publication: Publication;
    try {
      const read = await withQueryReadTimeout(this.#stop.signal, (signal) =>
        waitForOperation(this.ports.refresh(receipt, signal), signal)
      );
      if (!hold.active()) return;
      publication = hold.checkPublication(saved, receipt, read);
    } catch (error) {
      if (hold.active()) this.#show({ kind: "read_failed", receipt, error });
      return;
    }
    this.#pending = undefined;
    this.#held = undefined;
    this.sync.signal.removeEventListener("abort", this.#retire);
    const backedUp = hold.published(saved, publication.basis);
    this.#show({
      kind: "succeeded",
      publication,
      backedUp,
      submitted: receipt.operation.body.submit_for_review
    });
  }
}
