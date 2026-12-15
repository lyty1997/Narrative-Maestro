/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：沿冻结的生成身份先核对章节元数据，再按需请求同键终态。
 */

import type { ChapterResource } from "@narrative-maestro/shared";
import { CancelledError, type QueryClient } from "@tanstack/react-query";

import { ApiError } from "../../api/client.ts";
import { subscribeSessionQueryClientRetirement } from "../../api/session-query-client.ts";
import {
  isTemporaryChapterReadFailure,
  readFreshChapterDetail,
  type ChapterRoute
} from "../chapters/use-chapter-detail.ts";
import { requireWriterOperation, type WriterOperation } from "./action.ts";
import {
  WriterAttemptController,
  WriterNotSentError,
  type WriterAttemptResult,
  type WriterAttemptUpdate,
  type WriterTerminal
} from "./attempt.ts";
import { runWriterWindow } from "./window.ts";

type Interrupted = Extract<WriterAttemptResult, { kind: "reconcile" }>;
type Source = Interrupted | (ChapterRoute & { readonly kind: "refresh" });
type Confirmed = WriterTerminal | { readonly kind: "observed"; readonly chapter: Readonly<ChapterResource> };
interface Unconfirmed {
  readonly kind: "outcome_unknown";
  readonly cause: unknown;
}

export type WriterRecoveryProgress =
  | { readonly kind: "checking"; readonly round: number; readonly cause: unknown }
  | { readonly kind: "attempt"; readonly update: WriterAttemptUpdate };

export type WriterRecoveryResult = Confirmed | Unconfirmed | { readonly kind: "detached" };

// 首个窗口接管冻结操作，后续窗口只能由同一持有者显式继续。弱集合不保留请求或页面。
const claimed = new WeakSet<WriterOperation>();

export class WriterReconciler {
  readonly #owner = new AbortController();
  readonly #operation: WriterOperation | null;
  readonly #route: ChapterRoute;
  #phase: "idle" | "running" | "outcome_unknown" | "settled" = "idle";
  #cause: unknown;
  #reader: WriterAttemptController | undefined;
  #pending: Promise<void> | undefined;
  #terminal: WriterTerminal | undefined;

  constructor(
    private readonly client: QueryClient,
    source: Source,
    private readonly observe: (progress: WriterRecoveryProgress) => void
  ) {
    if (source.kind === "refresh") {
      this.#operation = null;
      this.#route = { projectId: source.projectId, chapterId: source.chapterId };
    } else {
      if (!source.effects.some((effect) => effect.type === "reconcile_writer_operation"))
        throw new Error("生成流缺少对账指令");
      this.#operation = requireWriterOperation(source.operation);
      this.#route = this.#operation;
      this.#cause = source.cause;
    }
  }

  start(): Promise<WriterRecoveryResult> {
    return this.#run("idle");
  }

  continue(): Promise<WriterRecoveryResult> {
    return this.#run("outcome_unknown");
  }

  stopReceiving(): boolean {
    return this.#reader?.stopReceiving() ?? false;
  }

  dispose(): void {
    this.#owner.abort();
    this.#reader?.dispose();
    this.#terminal = undefined;
  }

  async #run(expected: "idle" | "outcome_unknown"): Promise<WriterRecoveryResult> {
    const owner = this.#owner.signal;
    owner.throwIfAborted();
    if (this.#phase !== expected) throw new Error("生成对账窗口不能重复开启");
    if (expected === "idle" && this.#operation) {
      if (claimed.has(this.#operation)) throw new Error("生成操作已有对账持有者");
      claimed.add(this.#operation);
    }
    this.#phase = "running";
    const stop = subscribeSessionQueryClientRetirement(this.client, () => {
      this.dispose();
    });
    try {
      const result = await runWriterWindow<Confirmed | Unconfirmed>(owner, (signal, round, assertOpen) =>
        this.#probe(signal, round, assertOpen)
      );
      if (owner.aborted) return { kind: "detached" };
      if (result && result.kind !== "outcome_unknown") {
        this.#terminal = undefined;
        return result;
      }
      this.#phase = "outcome_unknown";
      return result ?? { kind: "outcome_unknown", cause: this.#cause };
    } catch (error) {
      if (owner.aborted) return { kind: "detached" };
      throw error;
    } finally {
      stop();
      this.#reader?.endWindow();
      if (this.#phase === "running") this.#phase = "settled";
    }
  }

  async #probe(
    signal: AbortSignal,
    round: number,
    assertOpen: () => void
  ): Promise<Confirmed | Unconfirmed | undefined> {
    this.observe({ kind: "checking", round, cause: this.#cause });
    // 即使传输忽略上次窗口的 abort，继续对账也不能与尚未退出的同键接收者重叠。
    if (this.#pending) await this.#pending;
    assertOpen();
    if (this.#terminal) return this.#terminal;
    let chapter: Readonly<ChapterResource>;
    try {
      chapter = await readFreshChapterDetail(
        this.client,
        this.#route,
        false,
        signal,
        "refresh",
        this.#operation?.identity.traceId
      );
    } catch (error) {
      if (!isTemporaryChapterReadFailure(error) && !(error instanceof CancelledError)) throw error;
      this.#cause = error;
      return undefined;
    }
    assertOpen();
    if (chapter.status === "DRAFTING" && chapter.draft_substate === "streaming") return undefined;
    if (!this.#operation) return { kind: "observed", chapter };
    const reader = new WriterAttemptController();
    this.#reader = reader;
    const attempt = reader.run(
      this.#operation,
      (update) => {
        if (!signal.aborted) this.observe({ kind: "attempt", update });
      },
      { assertWindowOpen: assertOpen }
    );
    // 后继窗口只等旧读者退出并接收已验证的终态。旧请求拒绝由下方原窗口处理，不能传给新窗口。
    const pending = attempt.then(
      (result) => {
        if (result.kind === "terminal" && !this.#owner.signal.aborted) this.#terminal = result;
      },
      () => undefined
    );
    this.#pending = pending;
    try {
      const result = await attempt;
      assertOpen();
      if (result.kind === "terminal") return result;
      if (result.kind === "detached") throw new Error("当前对账意外失去生成流");
      this.#cause = result.cause;
    } catch (error) {
      assertOpen();
      // 本次前置拒绝不能结算旧请求，也不能在 CSRF 两次拒绝后继续自动发送。
      if (error instanceof WriterNotSentError) return { kind: "outcome_unknown", cause: error.cause };
      // 仅同键 reclaim 的旧租约冲突仍可重试；新任务首次争锁由上层按明确拒绝处理。
      if (!(
        error instanceof ApiError &&
        (error.errorCode === "gitea.unavailable" ||
          (error.errorCode === "chapter.streaming_locked" && error.httpStatus === 423))
      ))
        throw error;
      this.#cause = error;
    } finally {
      reader.dispose();
      if (this.#reader === reader) this.#reader = undefined;
      if (this.#pending === pending) this.#pending = undefined;
    }
    if (!signal.aborted) this.observe({ kind: "checking", round, cause: this.#cause });
    return undefined;
  }
}
