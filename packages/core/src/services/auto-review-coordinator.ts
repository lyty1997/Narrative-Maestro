/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：以持久请求为权威，串行协调自动审核的唤醒与恢复。
 */

import { createUuidV7, UuidSchema } from "@narrative-maestro/shared";
import type { ErrorCode } from "@narrative-maestro/shared";

import { DomainError } from "../errors.ts";
import type {
  AutoReviewScanPage,
  AutoReviewScanSource,
  AutoReviewSettlementSource,
  AutoReviewWorkItem,
  InvalidAutoReviewScanItem
} from "../repositories/auto-review-scan-repository.ts";
import { AutoReviewScanFailure } from "../repositories/auto-review-scan-repository.ts";
import type { AutoReviewScanFailureReason } from "../repositories/auto-review-scan-repository.ts";
import { autoReviewWorkItemToDispatch } from "./auto-review-request.ts";
import type { AutoReviewWakeSink } from "./auto-review-trigger.ts";
import type { ReviewerService } from "./reviewer-service.ts";

const INTERVAL_MS = 30_000;
const PAGE_SIZE = 100;
const MAX_WAKE_IDS = 100;

export type AutoReviewCoordinatorDiagnostic =
  | {
      readonly event: "auto_review.invalid";
      readonly requestId: string;
      readonly tenantId: string;
      readonly reason: InvalidAutoReviewScanItem["reason"];
    }
  | {
      readonly event: "auto_review.scan_failed";
      readonly code: ErrorCode;
      readonly reason: AutoReviewScanFailureReason;
    }
  | {
      readonly event: "auto_review.dispatch_failed";
      readonly requestId: string;
      readonly tenantId: string;
      readonly code: ErrorCode;
    };

export interface AutoReviewCoordinator extends AutoReviewWakeSink {
  start(): void;
  wake(requestId: string): void;
  close(): Promise<void>;
}

export interface AutoReviewCoordinatorDeps {
  readonly scanSource: AutoReviewScanSource;
  readonly reviewerService: Pick<ReviewerService, "review">;
  readonly settlementSource: AutoReviewSettlementSource;
  readonly onDiagnostic: (diagnostic: AutoReviewCoordinatorDiagnostic) => void;
  /** 仅供测试控制时钟；生产使用 30 秒。 */
  readonly intervalMs?: number;
}

interface Sweep {
  cursor: string | undefined;
  page: AutoReviewScanPage | undefined;
  index: number;
  settledIndex: number;
  /** 当前页内定向唤醒和扫描互不重复。 */
  seen: Set<string>;
}

function errorCode(error: unknown): ErrorCode {
  return error instanceof DomainError ? error.code : "system.unknown";
}

function scanFailureReason(error: unknown): AutoReviewScanFailureReason {
  return error instanceof AutoReviewScanFailure ? error.reason : "unavailable";
}

export function createAutoReviewCoordinator(
  deps: Readonly<AutoReviewCoordinatorDeps>
): AutoReviewCoordinator {
  const intervalMs = deps.intervalMs ?? INTERVAL_MS;
  if (!Number.isSafeInteger(intervalMs) || intervalMs < 1) throw new RangeError("自动审核扫描间隔无效");
  let started = false;
  let closed = false;
  let timer: ReturnType<typeof setInterval> | undefined;
  let running: Promise<void> | undefined;
  let closePromise: Promise<void> | undefined;
  let sweepRequested = false;
  let sweep: Sweep | undefined;
  let lastWasWake = false;
  let activeRequestId: string | undefined;
  const wakeIds = new Set<string>();

  const report = (diagnostic: AutoReviewCoordinatorDiagnostic): void => {
    try {
      deps.onDiagnostic(diagnostic);
    } catch {
      // 观察者不能阻断其他请求；这里也不能记录未经脱敏的异常内容。
    }
  };
  const reportInvalid = (item: InvalidAutoReviewScanItem): void => {
    report({
      event: "auto_review.invalid",
      requestId: item.requestId,
      tenantId: item.tenantId,
      reason: item.reason
    });
  };
  const dispatch = async (item: AutoReviewWorkItem): Promise<void> => {
    if (closed) return;
    activeRequestId = item.requestId.toLowerCase();
    try {
      const { tenantContext, command, commandContext } = autoReviewWorkItemToDispatch(item);
      await deps.reviewerService.review(
        tenantContext,
        { requestId: createUuidV7(), traceId: createUuidV7(), startedAt: new Date() },
        command,
        commandContext
      );
    } catch (error) {
      report({
        event: "auto_review.dispatch_failed",
        requestId: item.requestId,
        tenantId: item.tenantId,
        code: errorCode(error)
      });
    } finally {
      activeRequestId = undefined;
    }
  };
  const lookupWake = async (requestId: string): Promise<void> => {
    activeRequestId = requestId;
    try {
      const found = await deps.scanSource.withScan((repository) =>
        repository.findUnsettledAutoReviewRequest(requestId)
      );
      if (closed || found === null) return;
      if (found.kind === "invalid") reportInvalid(found.item);
      else {
        sweep?.seen.add(requestId);
        await dispatch(found.item);
      }
    } catch (error) {
      if (!closed)
        report({
          event: "auto_review.scan_failed",
          code: errorCode(error),
          reason: scanFailureReason(error)
        });
    } finally {
      activeRequestId = undefined;
    }
  };
  const advanceSweep = async (current: Sweep): Promise<void> => {
    const item = current.page?.items[current.index];
    if (item !== undefined) {
      current.index += 1;
      const requestId = item.requestId.toLowerCase();
      if (!current.seen.has(requestId)) {
        current.seen.add(requestId);
        await dispatch(item);
      }
      return;
    }
    const settled = current.page?.settled[current.settledIndex];
    if (settled !== undefined) {
      current.settledIndex += 1;
      try {
        await deps.settlementSource.reconcile(settled);
      } catch (error) {
        if (!closed)
          report({
            event: "auto_review.scan_failed",
            code: errorCode(error),
            reason: scanFailureReason(error)
          });
      }
      return;
    }
    if (current.page?.nextCursor === null) {
      sweep = undefined;
      return;
    }
    if (current.page !== undefined) current.cursor = current.page.nextCursor;
    try {
      const page = await deps.scanSource.withScan((repository) =>
        repository.listUnsettledAutoReviewRequests({
          limit: PAGE_SIZE,
          ...(current.cursor === undefined ? {} : { cursor: current.cursor })
        })
      );
      if (closed) return;
      current.page = page;
      current.index = 0;
      current.settledIndex = 0;
      current.seen.clear();
      for (const invalid of page.invalid) reportInvalid(invalid);
    } catch (error) {
      sweep = undefined;
      if (!closed)
        report({
          event: "auto_review.scan_failed",
          code: errorCode(error),
          reason: scanFailureReason(error)
        });
    }
  };
  const drain = async (): Promise<void> => {
    while (!closed) {
      if (sweep === undefined && sweepRequested) {
        sweepRequested = false;
        sweep = { cursor: undefined, page: undefined, index: 0, settledIndex: 0, seen: new Set<string>() };
      }
      const wakeId = wakeIds.values().next().value;
      if (wakeId !== undefined && (sweep === undefined || !lastWasWake)) {
        wakeIds.delete(wakeId);
        lastWasWake = true;
        await lookupWake(wakeId);
      } else if (sweep !== undefined) {
        lastWasWake = false;
        await advanceSweep(sweep);
      } else {
        return;
      }
    }
  };
  const schedule = (): void => {
    if (!started || closed || running !== undefined) return;
    const work = Promise.resolve().then(drain);
    running = work;
    void work
      .catch((error: unknown) => {
        if (!closed)
          report({
            event: "auto_review.scan_failed",
            code: errorCode(error),
            reason: scanFailureReason(error)
          });
        sweep = undefined;
      })
      .finally(() => {
        if (running === work) running = undefined;
        if (!closed && (wakeIds.size > 0 || sweepRequested || sweep !== undefined)) schedule();
      });
  };
  return {
    start() {
      if (started || closed) return;
      started = true;
      sweepRequested = true;
      timer = setInterval(() => {
        sweepRequested = true;
        schedule();
      }, intervalMs);
      timer.unref();
      schedule();
    },
    wake(requestId) {
      if (closed || !UuidSchema.safeParse(requestId).success) return;
      const id = requestId.toLowerCase();
      if (id === activeRequestId || wakeIds.has(id)) return;
      if (wakeIds.size < MAX_WAKE_IDS) wakeIds.add(id);
      else sweepRequested = true;
      schedule();
    },
    close() {
      if (closePromise !== undefined) return closePromise;
      closed = true;
      if (timer !== undefined) clearInterval(timer);
      wakeIds.clear();
      sweepRequested = false;
      // 同步停接单后立即开始回收专用池；Reviewer drain 由组合根并发触发。
      const closeSource = (close: () => Promise<void>): Promise<void> => {
        try {
          return close();
        } catch (error) {
          return Promise.reject(error instanceof Error ? error : new Error("自动审核连接池关闭失败"));
        }
      };
      const scanPoolClose = closeSource(() => deps.scanSource.close());
      const settlementPoolClose = closeSource(() => deps.settlementSource.close());
      closePromise = Promise.allSettled([
        running ?? Promise.resolve(),
        scanPoolClose,
        settlementPoolClose
      ]).then((results) => {
        const errors: Error[] = [];
        for (const result of results) {
          if (result.status !== "rejected") continue;
          const reason: unknown = result.reason;
          errors.push(reason instanceof Error ? reason : new Error("自动审核资源关闭失败"));
        }
        if (errors.length === 1 && errors[0] !== undefined) throw errors[0];
        if (errors.length > 1) throw new AggregateError(errors, "自动审核协调器关闭失败");
      });
      return closePromise;
    }
  };
}
