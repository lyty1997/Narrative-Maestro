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
  type WriterAttemptResult,
  type WriterAttemptUpdate,
  type WriterTerminal
} from "./attempt.ts";
import { runWriterWindow } from "./window.ts";

type Interrupted = Extract<WriterAttemptResult, { kind: "reconcile" }>;
type Source = Interrupted | (ChapterRoute & { readonly kind: "refresh" });
type Confirmed = WriterTerminal | { readonly kind: "observed"; readonly chapter: Readonly<ChapterResource> };

export type WriterRecoveryProgress =
  | { readonly kind: "checking"; readonly round: number; readonly cause: unknown }
  | { readonly kind: "attempt"; readonly update: WriterAttemptUpdate };

export type WriterRecoveryResult =
  Confirmed | { readonly kind: "outcome_unknown"; readonly cause: unknown } | { readonly kind: "detached" };

// 首个窗口接管冻结操作，后续窗口只能由同一持有者显式继续。弱集合不保留请求或页面。
const claimed = new WeakSet<WriterOperation>();

export class WriterReconciler {
  readonly #owner = new AbortController();
  readonly #operation: WriterOperation | null;
  readonly #route: ChapterRoute;
  #phase: "idle" | "running" | "outcome_unknown" | "settled" = "idle";
  #cause: unknown;
  #reader: WriterAttemptController | undefined;
  #pending: Promise<WriterAttemptResult> | undefined;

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
      const result = await runWriterWindow<Confirmed>(owner, (signal, round) => this.#probe(signal, round));
      if (owner.aborted) return { kind: "detached" };
      if (result) return result;
      this.#phase = "outcome_unknown";
      return { kind: "outcome_unknown", cause: this.#cause };
    } catch (error) {
      if (owner.aborted) return { kind: "detached" };
      throw error;
    } finally {
      stop();
      this.#reader?.dispose();
      this.#reader = undefined;
      if (this.#phase === "running") this.#phase = "settled";
    }
  }

  async #probe(signal: AbortSignal, round: number): Promise<Confirmed | undefined> {
    this.observe({ kind: "checking", round, cause: this.#cause });
    // 即使传输忽略上次窗口的 abort，继续对账也不能与尚未退出的同键接收者重叠。
    if (this.#pending) await this.#pending;
    signal.throwIfAborted();
    let chapter: Readonly<ChapterResource>;
    try {
      chapter = await readFreshChapterDetail(this.client, this.#route, false, signal);
    } catch (error) {
      if (!isTemporaryChapterReadFailure(error) && !(error instanceof CancelledError)) throw error;
      this.#cause = error;
      return undefined;
    }
    signal.throwIfAborted();
    if (chapter.status === "DRAFTING" && chapter.draft_substate === "streaming") return undefined;
    if (!this.#operation) return { kind: "observed", chapter };
    const reader = new WriterAttemptController();
    this.#reader = reader;
    const attempt = reader.run(this.#operation, (update) => {
      if (!signal.aborted) this.observe({ kind: "attempt", update });
    });
    this.#pending = attempt;
    try {
      const result = await attempt;
      signal.throwIfAborted();
      if (result.kind === "terminal") return result;
      if (result.kind === "detached") throw new Error("当前对账意外失去生成流");
      this.#cause = result.cause;
    } catch (error) {
      // 旧操作可能已写入 Git，存储暂不可读不能证明该操作已经失败。
      if (!(error instanceof ApiError && error.errorCode === "gitea.unavailable")) throw error;
      this.#cause = error;
    } finally {
      reader.dispose();
      if (this.#reader === reader) this.#reader = undefined;
      if (this.#pending === attempt) this.#pending = undefined;
    }
    if (!signal.aborted) this.observe({ kind: "checking", round, cause: this.#cause });
    return undefined;
  }
}
