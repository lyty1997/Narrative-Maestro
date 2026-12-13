/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：在章节页面内串联生成、接收、未知结果对账和正式结果展示。
 */

import {
  ErrorCodeSchema,
  type WriterProgressStage,
  type WriterStreamErrorCode
} from "@narrative-maestro/shared";
import type { QueryClient } from "@tanstack/react-query";
import { ApiError } from "../../api/client.ts";
import { formatErrorMessage, presentApiError } from "../../api/errors.ts";
import { WriteDispatch } from "../../api/operation-utils.ts";
import { isInterruptedQuery, withQueryReadTimeout } from "../../api/query-cache.ts";
import { qk } from "../../api/query-keys.ts";
import {
  isRetiredSessionQueryClient,
  subscribeSessionQueryClientRetirement
} from "../../api/session-query-client.ts";
import {
  isTemporaryChapterReadFailure,
  readCurrentChapterDetail,
  readFreshChapterDetail,
  type ChapterRoute
} from "../chapters/use-chapter-detail.ts";
import { readCurrentRuleList, readFreshRuleChapter } from "../rules/use-rule-list.ts";
import { deriveWriterAction, type WriterOperation } from "./action.ts";
import {
  WriterAttemptController,
  WriterNotSentError,
  type WriterAttemptUpdate,
  type WriterTerminal
} from "./attempt.ts";
import { materializeWriterPreviewSegments } from "./preview-segments.ts";
import { WriterReconciler, type WriterRecoveryProgress, type WriterRecoveryResult } from "./reconcile.ts";
import { settleWriter, WriterSettlementError } from "./settlement.ts";

type Phase =
  "idle" | "reading" | "checking" | "settling" | "unknown" | "saved" | "failed" | "rejected" | "fault";
export interface WriterView {
  readonly phase: Phase;
  readonly message: string;
  readonly receiving: boolean;
  readonly preview: string;
  readonly desynced: boolean;
  readonly usage: readonly string[];
}

export const IDLE_WRITER: WriterView = {
  phase: "idle",
  message: "",
  receiving: false,
  preview: "",
  desynced: false,
  usage: []
};

const STAGES = {
  queued: "等待生成",
  assembling_context: "正在整理上下文",
  calling_provider: "正在准备生成",
  streaming: "正在生成正文",
  committing_git: "正在保存正文",
  updating_chapter: "正在更新章节",
  completed: "正在核对结果"
} as const satisfies Record<WriterProgressStage, string>;

function streamMessage(code: WriterStreamErrorCode | null): string {
  if (!code) return "本次生成已取消。";
  if (code === "content_safety.generated_blocked") return "生成内容未通过安全检查，未保存本次正文。";
  if (code === "writer.lease_lost") return "生成任务已失去执行权，请确认当前章节版本。";
  const known = ErrorCodeSchema.safeParse(code);
  return known.success ? formatErrorMessage(known.data) : "生成服务未完成本次请求，未保存本次正文。";
}

function progressMessage({ state }: WriterAttemptUpdate): string {
  if (state.streamError) return "生成遇到问题，正在核对结果";
  const stage = state.progress?.payload.stage;
  if (stage && stage !== "streaming" && state.progress.sequence === state.lastSequence) return STAGES[stage];
  const thinking = state.preview.diagnosticThinkingChunks;
  if (thinking.kind === "segment" && thinking.value.sequence === state.lastSequence) return "思考中";
  return state.preview.contentChunks.count > 0 ? "正在生成正文" : stage ? STAGES[stage] : "已连接，等待生成";
}

function displayUsage(state: WriterAttemptUpdate["state"]): readonly string[] {
  return state.usageJournal.map(
    ({ payload }) =>
      `第 ${String(payload.attempt_no)} 次调用 · 输入 ${String(payload.input_tokens)} / 输出 ${String(payload.output_tokens)} token · ${String(payload.cost_microunits / 1_000_000)} ${payload.currency}`
  );
}

/** 正文观察者可能比元数据更早看见一次发布。已知旧的元数据不能授权首次出站。 */
export function readWriterChapter(
  client: QueryClient,
  route: ChapterRoute
): ReturnType<typeof readCurrentChapterDetail> {
  const chapter = readCurrentChapterDetail(client, route, false);
  if (!chapter) return undefined;
  const body = readCurrentChapterDetail(client, route, true);
  if (
    body &&
    (body.revision > chapter.revision ||
      (body.revision === chapter.revision && body.git_ref !== chapter.git_ref))
  )
    return undefined;
  return chapter;
}

/** 一个挂载周期只持有当前操作。React 只接收显示模型，流、重试身份和部分片段不进入持久存储。 */
export class WriterFlow {
  readonly #owner = new AbortController();
  readonly #attempt = new WriterAttemptController();
  readonly #stopSession: () => void;
  #recovery: WriterReconciler | undefined;
  #terminal: WriterTerminal | undefined;
  #dispatch: WriteDispatch | undefined;
  #state = IDLE_WRITER;
  #running = false;
  #batch: ReturnType<typeof setTimeout> | undefined;
  #latest: WriterAttemptUpdate | undefined;

  constructor(
    private readonly client: QueryClient,
    private readonly route: ChapterRoute,
    private readonly publish: (state: WriterView) => void
  ) {
    this.#stopSession = subscribeSessionQueryClientRetirement(client, () => {
      this.#release();
    });
  }

  dispose(): void {
    this.#stopSession();
    this.#release();
  }

  #release(): void {
    if (this.#owner.signal.aborted) return;
    this.#owner.abort();
    this.#clearBatch();
    this.#attempt.dispose();
    this.#recovery?.dispose();
    this.#terminal = undefined;
    if (this.#dispatch?.mayHaveWritten && !isRetiredSessionQueryClient(this.client)) {
      // 离页后结算不会再刷新列表。先回滚详情，再撤销本章与项目列表的旧快照，不在离页时发请求。
      const queryKey = qk.chapterRoot(this.route.chapterId);
      void this.client.cancelQueries({ queryKey });
      void this.client.invalidateQueries({ queryKey, refetchType: "none" });
      void this.client.invalidateQueries({
        queryKey: qk.chapters(this.route.projectId),
        exact: true,
        refetchType: "none"
      });
    }
  }

  #clearBatch(): void {
    if (this.#batch !== undefined) clearTimeout(this.#batch);
    this.#batch = undefined;
    this.#latest = undefined;
  }

  #show(phase: Phase, message: string, overrides: Partial<WriterView> = {}): void {
    this.#clearBatch();
    if (this.#owner.signal.aborted) return;
    this.#state = { ...this.#state, phase, message, preview: "", receiving: false, ...overrides };
    this.publish(this.#state);
  }

  #observe = (update: WriterAttemptUpdate): void => {
    if (this.#owner.signal.aborted) return;
    const { receiving, state } = update;
    if (!receiving || state.lastSequence === 0 || state.streamError) {
      this.#show("reading", !receiving ? "正在连接生成服务" : progressMessage(update), {
        receiving,
        desynced: state.desynced,
        usage: displayUsage(state)
      });
      return;
    }
    // 每批仅展开最新的正文链。思考内容始终留在接收层，不传给组件。
    this.#latest = update;
    this.#batch ??= setTimeout(() => {
      const current = this.#latest;
      if (!current) return;
      const { preview, desynced } = current.state;
      const content = materializeWriterPreviewSegments(preview.contentChunks)
        .map((chunk) => chunk.payload.text)
        .join("");
      this.#show("reading", progressMessage(current), {
        receiving: true,
        preview: content,
        desynced,
        usage: displayUsage(current.state)
      });
    }, 80);
  };

  #progress = (progress: WriterRecoveryProgress): void => {
    if (progress.kind === "attempt") this.#observe(progress.update);
    else this.#show("checking", `正在核对后台生成结果 · 第 ${String(progress.round)} 次查询`);
  };

  #run(work: () => Promise<void>): void {
    if (this.#owner.signal.aborted || this.#running) return;
    this.#running = true;
    void work()
      .catch((error: unknown) => {
        if (this.#owner.signal.aborted) return;
        if (error instanceof WriterNotSentError) {
          this.#dispatch = undefined;
          this.#show(
            "idle",
            error.cause instanceof ApiError ? presentApiError(error.cause).message : error.message
          );
          return;
        }
        if (error instanceof ApiError) {
          const safe = presentApiError(error);
          this.#show(
            "rejected",
            [safe.message, ...safe.references.map((ref) => ref.label + " " + ref.shortId)].join(" · ")
          );
        } else {
          this.#show(
            "fault",
            error instanceof WriterSettlementError
              ? "已收到生成结果，但章节版本或审核依据不一致。请刷新页面核对。"
              : "无法确认生成结果，请刷新页面核对当前章节。"
          );
        }
      })
      .finally(() => {
        this.#running = false;
      });
  }
  #begin(): void {
    this.#recovery?.dispose();
    this.#recovery = undefined;
    this.#terminal = undefined;
    this.#dispatch = undefined;
    this.#state = IDLE_WRITER;
  }

  // 首次握手的 CSRF 等待期间，章节和规则可能已换代。只复核冻结的断言，不生成替代请求。
  #isCurrent(operation: WriterOperation): boolean {
    const chapter = readWriterChapter(this.client, this.route);
    if (chapter?.revision !== operation.body.chapter_revision) return false;
    const rules = readCurrentRuleList(this.client, {
      projectId: this.route.projectId,
      chapterNumber: chapter.chapter_number,
      volumeId: chapter.volume_id.toLowerCase()
    });
    const entry = deriveWriterAction({ ...this.route, chapter, rules, interactive: true });
    return (
      entry.kind === "ready" &&
      entry.basis.ruleId === operation.body.rule_id &&
      entry.basis.ruleRevision === operation.body.rule_revision
    );
  }

  generate(operation: WriterOperation): void {
    if (!canStartWriter(this.#state)) return;
    this.#run(async () => {
      this.#begin();
      this.#dispatch = new WriteDispatch();
      const result = await this.#attempt.run(operation, this.#observe, {
        dispatch: this.#dispatch,
        isCurrent: () => this.#isCurrent(operation)
      });
      if (this.#owner.signal.aborted || result.kind === "detached") return;
      if (result.kind === "terminal") return this.#settle(result);
      this.#recovery = new WriterReconciler(this.client, result, this.#progress);
      await this.#finish(await this.#recovery.start());
    });
  }

  observeBackground(): void {
    if (!canStartWriter(this.#state)) return;
    this.#run(() => this.#watch());
  }

  async #watch(): Promise<void> {
    this.#begin();
    this.#recovery = new WriterReconciler(this.client, { kind: "refresh", ...this.route }, this.#progress);
    await this.#finish(await this.#recovery.start());
  }

  async #readEntry(signal: AbortSignal): Promise<"streaming" | "idle"> {
    const chapter = await readFreshChapterDetail(this.client, this.route, false, signal);
    const entry = deriveWriterAction({ ...this.route, chapter, interactive: true, rules: undefined });
    if (entry.kind === "streaming") return "streaming";
    if (entry.kind === "unavailable" && entry.reason === "rule") {
      await readFreshRuleChapter(
        this.client,
        {
          projectId: this.route.projectId,
          chapterNumber: chapter.chapter_number,
          volumeId: chapter.volume_id.toLowerCase()
        },
        signal
      );
    }
    return "idle";
  }

  refresh(): void {
    if (this.#state.phase !== "rejected") return;
    this.#run(async () => {
      if (this.#terminal) return this.#settle(this.#terminal);
      this.#show("checking", "正在重新读取章节");
      const entry = await withQueryReadTimeout(this.#owner.signal, (signal) => this.#readEntry(signal)).catch(
        (error: unknown) => {
          // 生成已被拒绝，只有本次 GET 未完成。业务错误仍由统一分支展示错误码对应的文案与编号。
          if (
            error instanceof ApiError ||
            (!isTemporaryChapterReadFailure(error) && !isInterruptedQuery(error))
          )
            throw error;
          return "rejected" as const;
        }
      );
      if (entry === "rejected") {
        this.#show("rejected", "暂时无法读取章节或规则，请重新读取。");
        return;
      }
      if (entry === "streaming") return this.#watch();
      this.#begin();
      this.#show("idle", "");
    });
  }

  /** 已有终态只能重读。未知结果必须先等本轮元数据提交，才可判断是否重放原请求。 */
  continue(): void {
    if (this.#state.phase !== "unknown") return;
    this.#run(async () => {
      if (this.#terminal) return this.#settle(this.#terminal);
      if (this.#recovery) return this.#finish(await this.#recovery.continue());
      throw new Error("当前窗口没有可用的生成身份");
    });
  }

  stopReceiving(): void {
    if (this.#attempt.stopReceiving() || this.#recovery?.stopReceiving())
      this.#show("checking", "本页已停止接收，后台任务仍可继续。");
  }

  async #finish(result: WriterRecoveryResult): Promise<void> {
    if (this.#owner.signal.aborted || result.kind === "detached") return;
    if (result.kind === "outcome_unknown") {
      const message =
        result.cause instanceof ApiError ? presentApiError(result.cause).message : "暂时无法确认生成结果。";
      this.#show("unknown", message + "可继续核对同一任务。");
      return;
    }
    if (result.kind === "terminal") return this.#settle(result);
    this.#show("idle", "");
  }

  async #settle(terminal: WriterTerminal): Promise<void> {
    this.#terminal = terminal;
    this.#show("settling", "正在读取当前章节", {
      desynced: terminal.state.desynced,
      usage: displayUsage(terminal.state)
    });
    const result = await settleWriter(this.client, terminal, this.#owner.signal);
    if (result.kind === "outcome_unknown") {
      this.#show("unknown", "生成任务已结束，暂时无法确认当前版本。继续对账只会重新读取章节。");
      return;
    }
    this.#terminal = undefined;
    this.#dispatch = undefined;
    if (result.kind === "failed") this.#show("failed", streamMessage(result.errorCode));
    else this.#show("saved", "本次生成已保存。");
  }
}

export function canStartWriter(state: WriterView): boolean {
  return state.phase === "idle" || state.phase === "saved" || state.phase === "failed";
}
