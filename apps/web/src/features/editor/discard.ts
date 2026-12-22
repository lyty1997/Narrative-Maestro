/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：维护一次丢弃意图的确认、同键对账和成功后只读核实，隔离编辑期结束后的响应。
 */

import type { DraftDiscardResponse } from "@narrative-maestro/shared";
import { ApiError } from "../../api/client.ts";
import {
  classifyIdempotentWriteFailure,
  waitForWriteOperation,
  WriteDispatch
} from "../../api/operation-utils.ts";
import { DraftReadMismatchError } from "../chapters/draft-read.ts";
import { confirmsDiscard, freezeDiscard, sendDiscard, type DiscardOperation } from "./discard-api.ts";
import { conflictView } from "./draft-conflict.ts";
import type { DraftHold } from "./draft-hold.ts";
import type { DraftSync } from "./draft-sync.ts";
import type { EditorSnapshot } from "./startup.ts";
import type { ActiveDraftState } from "./sync-state.ts";

export interface DiscardProposal {
  readonly seen: EditorSnapshot;
  readonly modified: string | null;
}

interface Confirming {
  readonly kind: "confirming";
  readonly proposal: DiscardProposal;
}
interface Uncertain {
  readonly kind: "unknown";
  readonly operation: DiscardOperation;
  readonly error: unknown;
}
interface Receipt {
  readonly operation: DiscardOperation;
  readonly result: Readonly<DraftDiscardResponse>;
}
interface Unread {
  readonly kind: "read_failed";
  readonly receipt: Receipt;
  readonly error: unknown;
}

export type DiscardState = (
  | { readonly kind: "idle" | "sending" | "checking" | "stopped" }
  | Confirming
  | Uncertain
  | Unread
  | { readonly kind: "failed"; readonly error: unknown; readonly readError?: unknown }
  | { readonly kind: "succeeded"; readonly discarded: boolean }
) & { readonly undo?: true };

const finalErrors = [
  "chapter.not_found",
  "chapter.edit_not_allowed",
  "chapter.draft_revision_conflict",
  "chapter.revision_conflict",
  "chapter.git_ref_conflict",
  "chapter.draft_base_conflict"
] as const;

export function canRequestDiscard(state: DiscardState): boolean {
  return state.kind === "idle" || state.kind === "failed";
}

/** 对比框和关闭后的页面应解释同一次撤销。后续编辑产生的新冲突不能沿用旧结论。 */
export function undoNotice(state: DiscardState, cause: unknown): string | undefined {
  if (state.kind !== "failed" || !state.undo || state.error !== cause) return;
  if (cause instanceof ApiError && cause.httpStatus === 409) {
    if (cause.errorCode === "chapter.draft_revision_conflict") return "工作稿已变，这次没有撤销采纳。";
    if (cause.errorCode === "chapter.revision_conflict" || cause.errorCode === "chapter.git_ref_conflict")
      return "章节版本已变，这次没有撤销采纳。";
    if (cause.errorCode === "chapter.draft_base_conflict") return "章节已有更新，这次没有撤销采纳。";
  }
  return "无法确认已恢复原稿，请核对最新正式版和工作稿。";
}

export class DiscardController {
  #state: DiscardState = Object.freeze({ kind: "idle" });
  #held: DraftHold | null = null;
  #undo = false;
  readonly #stop = new AbortController();

  constructor(
    private readonly sync: DraftSync,
    private readonly update: (state: DiscardState) => void,
    private readonly send: typeof sendDiscard = sendDiscard
  ) {}

  get state(): DiscardState {
    return this.#state;
  }

  #show(state: DiscardState): void {
    if (this.#stop.signal.aborted) return;
    this.#state = Object.freeze(this.#undo ? { ...state, undo: true as const } : state);
    this.update(this.#state);
  }

  #detach(): void {
    this.#held?.signal.removeEventListener("abort", this.#retire);
    this.#held = null;
  }

  readonly #retire = (): void => {
    this.#detach();
    this.#show({ kind: "stopped" });
    this.#stop.abort();
  };

  dispose(): void {
    const held = this.#held;
    this.#detach();
    this.#stop.abort();
    // 对话框撤销可以恢复计时。已发出的命令可能改变云端，不能因组件重挂而自动重试保存。
    if (this.#state.kind === "confirming") held?.resume();
    else held?.block(new DraftReadMismatchError());
    this.#state = Object.freeze({ kind: "stopped" });
  }

  active(previous: DiscardState): boolean {
    return this.#state === previous && !this.#stop.signal.aborted && !!this.#held?.active();
  }

  request(state: ActiveDraftState, purpose?: "undo"): void {
    if (!canRequestDiscard(this.#state) || this.#stop.signal.aborted || state !== this.sync.getSnapshot())
      return;
    if (state.kind === "conflict" && (!state.conflict || conflictView(state.conflict)?.readOnly !== null))
      return;
    if (purpose === "undo") {
      const { draft, local } = state.snapshot;
      if (
        state.kind !== "ready" ||
        state.dirty ||
        !draft.has_unpublished_draft ||
        state.edit?.content !== draft.draft_content_temp ||
        (local?.working && local.working.content !== draft.draft_content_temp)
      )
        return;
    }
    this.#undo = purpose === "undo";
    const held = this.sync.hold(state);
    if (!held?.exact()) {
      held?.block(new DraftReadMismatchError());
      this.#show({ kind: "failed", error: new DraftReadMismatchError() });
      return;
    }
    this.#held = held;
    held.signal.addEventListener("abort", this.#retire, { once: true });
    const modified = state.conflict?.work?.content ?? (state.dirty ? (state.edit?.content ?? null) : null);
    this.#show({
      kind: "confirming",
      proposal: Object.freeze({ seen: held.seen, modified })
    });
  }

  cancel(previous: Confirming): void {
    const held = this.#held;
    if (!held || !this.active(previous)) return;
    this.#detach();
    held.resume();
    this.#undo = false;
    this.#show({ kind: "idle" });
  }

  async confirm(previous: Confirming): Promise<void> {
    const held = this.#held;
    if (!held || !this.active(previous)) return;
    if (!held.current() || !held.exact()) {
      this.#failed(held, new DraftReadMismatchError());
      return;
    }
    const operation = freezeDiscard(held.seen, this.#undo);
    await this.#attempt(held, operation, false);
  }

  async reconcile(previous: Uncertain): Promise<void> {
    const held = this.#held;
    if (!held || !this.active(previous)) return;
    await this.#attempt(held, previous.operation, true);
  }

  async recheck(previous: Unread): Promise<void> {
    const held = this.#held;
    if (!held || !this.active(previous)) return;
    await this.#check(held, previous.receipt);
  }

  #failed(held: DraftHold, error: unknown, fresh?: EditorSnapshot, readError?: unknown): void {
    if (!held.active()) return;
    this.#detach();
    const denied = error instanceof ApiError && [401, 403, 404].includes(error.httpStatus);
    if (denied || !held.exact() || readError) held.block(error);
    else if (fresh && !held.current() && held.current(fresh)) held.block(error, fresh);
    else if (!held.current() || error instanceof DraftReadMismatchError) held.block(error);
    else held.rejected();
    this.#show({ kind: "failed", error, readError });
  }

  async #attempt(held: DraftHold, operation: DiscardOperation, replay: boolean): Promise<void> {
    this.#show({ kind: "sending" });
    const dispatch = new WriteDispatch();
    const signal = AbortSignal.any([this.#stop.signal, held.signal]);
    let result: Readonly<DraftDiscardResponse>;
    try {
      result = await waitForWriteOperation(
        (signal, guard) => this.send(operation, signal, guard),
        signal,
        () => {
          // 对账时原操作可能已经清理了云端，不能改用新版本或把已读到无稿当作本次成功。
          if (!held.exact() || (!replay && !held.current())) throw new DraftReadMismatchError();
        },
        dispatch
      );
      if (!held.active()) return;
      if (!confirmsDiscard(held.seen, result)) throw new DraftReadMismatchError();
    } catch (error) {
      if (!held.active()) return;
      if (classifyIdempotentWriteFailure(error, replay, finalErrors, dispatch) === "unknown") {
        this.#show({ kind: "unknown", operation, error });
        return;
      }
      if (error instanceof ApiError && (error.httpStatus === 409 || error.httpStatus === 422)) {
        this.#show({ kind: "checking" });
        try {
          const fresh = await held.reread(signal, operation.identity.traceId);
          this.#failed(held, error, fresh);
        } catch (cause) {
          this.#failed(held, error, undefined, cause);
        }
      } else this.#failed(held, error);
      return;
    }
    await this.#check(held, Object.freeze({ operation, result }));
  }

  async #check(held: DraftHold, receipt: Receipt): Promise<void> {
    this.#show({ kind: "checking" });
    const signal = AbortSignal.any([this.#stop.signal, held.signal]);
    let fresh: EditorSnapshot;
    try {
      fresh = await held.reread(signal, receipt.operation.identity.traceId);
    } catch (error) {
      if (held.active()) this.#show({ kind: "read_failed", receipt, error });
      return;
    }
    if (!held.active()) return;
    held.signal.removeEventListener("abort", this.#retire);
    if (!held.discard(receipt.result, fresh, this.#undo)) {
      this.#failed(held, new DraftReadMismatchError(), fresh);
      return;
    }
    this.#held = null;
    this.#show({ kind: "succeeded", discarded: receipt.result.discarded });
  }
}
