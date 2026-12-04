/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：验证自动审核协调器的恢复、唤醒、隔离与生命周期。
 */

import { afterEach, describe, expect, it, vi } from "vitest";

import { AutoReviewScanFailure, createAutoReviewCoordinator, DomainError } from "@narrative-maestro/core";
import { createUuidV7 } from "@narrative-maestro/shared";
import type {
  AutoReviewScanPage,
  AutoReviewScanRepository,
  AutoReviewScanSource,
  AutoReviewWorkItem,
  ReviewerService
} from "@narrative-maestro/core";

const settlementSource = {
  reconcile: () => Promise.reject(new Error("未配置终态复核")),
  close: () => Promise.resolve()
};

const ids = {
  tenant: "00000000-0000-7000-8000-000000000001",
  project: "00000000-0000-7000-8000-000000000002",
  user: "00000000-0000-7000-8000-000000000003",
  chapter: "00000000-0000-7000-8000-000000000004",
  rule: "00000000-0000-7000-8000-000000000005",
  one: "00000000-0000-7000-8000-000000000006",
  two: "00000000-0000-7000-8000-000000000007",
  invalid: "00000000-0000-7000-8000-000000000008"
} as const;

function item(requestId: string): AutoReviewWorkItem {
  return {
    requestId,
    tenantId: ids.tenant,
    projectId: ids.project,
    chapterId: ids.chapter,
    userId: ids.user,
    payload: {
      chapter_id: ids.chapter,
      chapter_revision: 1,
      git_ref: "abcdef123",
      round: "textual",
      source: "writer_generated",
      requested_by_user_id: ids.user,
      review_basis: {
        v: 1,
        rule_id: ids.rule,
        rule_revision: 1,
        detailed_outline: "细纲",
        writing_constraints: {},
        hook_design: {},
        author_intent_ids: []
      }
    }
  };
}

function setup(repository: AutoReviewScanRepository, review: ReviewerService["review"], intervalMs = 60_000) {
  const diagnostics: unknown[] = [];
  const scanSource: AutoReviewScanSource = {
    withScan: (fn) => fn(repository),
    close: () => Promise.resolve()
  };
  const coordinator = createAutoReviewCoordinator({
    settlementSource,
    scanSource,
    reviewerService: { review },
    onDiagnostic: (diagnostic) => diagnostics.push(diagnostic),
    intervalMs
  });
  return { coordinator, diagnostics };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

const empty = (): AutoReviewScanPage => ({ items: [], invalid: [], settled: [], nextCursor: null });
const noResult: ReviewerService["review"] = () =>
  Promise.resolve({ replayed: true, responseBody: {}, responseStatus: 200 });

afterEach(() => {
  vi.useRealTimers();
});

describe("AutoReviewCoordinator", () => {
  it("关闭时同时回收扫描池和终态池，并汇总两侧错误", async () => {
    const scanClose = vi.fn(() => Promise.reject(new Error("scan close failed")));
    const settlementClose = vi.fn(() => Promise.reject(new Error("settlement close failed")));
    const coordinator = createAutoReviewCoordinator({
      scanSource: {
        withScan: () => Promise.reject(new Error("不得扫描")),
        close: scanClose
      },
      settlementSource: {
        reconcile: () => Promise.reject(new Error("不得复核")),
        close: settlementClose
      },
      reviewerService: { review: noResult },
      onDiagnostic: () => undefined
    });
    const closing = coordinator.close();
    expect(coordinator.close()).toBe(closing);
    await expect(closing).rejects.toMatchObject({
      errors: [
        expect.objectContaining({ message: "scan close failed" }),
        expect.objectContaining({ message: "settlement close failed" })
      ]
    });
    expect(scanClose).toHaveBeenCalledTimes(1);
    expect(settlementClose).toHaveBeenCalledTimes(1);
  });

  it("旧版本留下的合法终态通过租户事务复核并清理，不派发审核", async () => {
    const reconcile = vi.fn<(requestId: string, generation: string) => Promise<boolean>>(() =>
      Promise.resolve(true)
    );
    const settlements = {
      reconcile: (candidate: { tenantId: string; userId: string; requestId: string; generation: string }) => {
        expect({ tenantId: candidate.tenantId, userId: candidate.userId }).toEqual({
          tenantId: ids.tenant,
          userId: ids.user
        });
        return reconcile(candidate.requestId, candidate.generation);
      },
      close: () => Promise.resolve()
    };
    const review = vi.fn(noResult);
    const source: AutoReviewScanSource = {
      withScan: (fn) =>
        fn({
          listUnsettledAutoReviewRequests: () =>
            Promise.resolve({
              items: [item(ids.one)],
              invalid: [],
              settled: [{ requestId: ids.two, tenantId: ids.tenant, userId: ids.user, generation: ids.rule }],
              nextCursor: null
            }),
          findUnsettledAutoReviewRequest: () => Promise.resolve(null)
        }),
      close: () => Promise.resolve()
    };
    const coordinator = createAutoReviewCoordinator({
      scanSource: source,
      reviewerService: { review },
      settlementSource: settlements,
      onDiagnostic: () => undefined
    });
    coordinator.start();
    await vi.waitFor(() => {
      expect(reconcile).toHaveBeenCalledWith(ids.two, ids.rule);
    });
    expect(review).toHaveBeenCalledTimes(1);
    await coordinator.close();
  });

  it("旧终态复核截止只报告安全原因，随后继续扫描", async () => {
    const diagnostics: unknown[] = [];
    const review = vi.fn(noResult);
    const coordinator = createAutoReviewCoordinator({
      scanSource: {
        withScan: (fn) =>
          fn({
            listUnsettledAutoReviewRequests: (query) =>
              Promise.resolve(
                query.cursor === undefined
                  ? {
                      items: [],
                      invalid: [],
                      settled: [
                        { requestId: ids.two, tenantId: ids.tenant, userId: ids.user, generation: ids.rule }
                      ],
                      nextCursor: "next"
                    }
                  : { items: [item(ids.one)], invalid: [], settled: [], nextCursor: null }
              ),
            findUnsettledAutoReviewRequest: () => Promise.resolve(null)
          }),
        close: () => Promise.resolve()
      },
      settlementSource: {
        reconcile: () => Promise.reject(new AutoReviewScanFailure("deadline", new Error("secret detail"))),
        close: () => Promise.resolve()
      },
      reviewerService: { review },
      onDiagnostic: (event) => diagnostics.push(event)
    });
    try {
      coordinator.start();
      await vi.waitFor(() => {
        expect(review).toHaveBeenCalledTimes(1);
      });
      expect(diagnostics).toContainEqual({
        event: "auto_review.scan_failed",
        code: "system.unknown",
        reason: "deadline"
      });
      expect(JSON.stringify(diagnostics)).not.toContain("secret detail");
    } finally {
      await coordinator.close();
    }
  });

  it("启动立即扫描，30 秒前不重复，满 30 秒扫描且关闭清除 timer", async () => {
    vi.useFakeTimers();
    const scan = vi.fn(() => Promise.resolve(empty()));
    const repository: AutoReviewScanRepository = {
      listUnsettledAutoReviewRequests: scan,
      findUnsettledAutoReviewRequest: () => Promise.resolve(null)
    };
    const scanSource: AutoReviewScanSource = {
      withScan: (fn) => fn(repository),
      close: () => Promise.resolve()
    };
    const coordinator = createAutoReviewCoordinator({
      settlementSource,
      scanSource,
      reviewerService: { review: noResult },
      onDiagnostic: () => undefined
    });
    coordinator.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(scan).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(1);
    await vi.advanceTimersByTimeAsync(29_999);
    expect(scan).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(scan).toHaveBeenCalledTimes(2);
    await coordinator.close();
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(scan).toHaveBeenCalledTimes(2);
  });
  it("启动扫描继续穿越已结算空页并隔离损坏请求", async () => {
    const scan = vi.fn(({ cursor }: { cursor?: string }) => {
      if (cursor === undefined)
        return Promise.resolve({ items: [], invalid: [], settled: [], nextCursor: "next" });
      return Promise.resolve({
        items: [item(ids.one)],
        invalid: [{ requestId: ids.invalid, tenantId: ids.tenant, reason: "invalid_settlement" as const }],
        settled: [],
        nextCursor: null
      });
    });
    const review = vi.fn(noResult);
    const { coordinator, diagnostics } = setup(
      { listUnsettledAutoReviewRequests: scan, findUnsettledAutoReviewRequest: () => Promise.resolve(null) },
      review
    );
    coordinator.start();
    await vi.waitFor(() => {
      expect(review).toHaveBeenCalledTimes(1);
    });
    expect(scan).toHaveBeenCalledTimes(2);
    expect(review.mock.calls[0]?.[0]).toEqual({ tenantId: ids.tenant, userId: ids.user });
    expect(review.mock.calls[0]?.[2].autoReviewRequestId).toBe(ids.one);
    expect(review.mock.calls[0]?.[3]).toEqual({
      operationType: "chapter.review",
      idempotencyKey: `chapter.review:${ids.one}`
    });
    expect(diagnostics).toEqual([
      {
        event: "auto_review.invalid",
        requestId: ids.invalid,
        tenantId: ids.tenant,
        reason: "invalid_settlement"
      }
    ]);
    await coordinator.close();
  });

  it("唤醒定向读取、重复合并；并发扫描和唤醒只允许一个 Reviewer", async () => {
    const first = deferred<Awaited<ReturnType<ReviewerService["review"]>>>();
    const review = vi.fn(noResult).mockImplementationOnce(() => first.promise);
    const find = vi.fn((id: string) => Promise.resolve({ kind: "item" as const, item: item(id) }));
    const scan = vi.fn(() =>
      Promise.resolve({
        items: [item(ids.one), item(ids.two)],
        invalid: [],
        settled: [],
        nextCursor: null
      })
    );
    const { coordinator } = setup(
      { listUnsettledAutoReviewRequests: scan, findUnsettledAutoReviewRequest: find },
      review
    );
    coordinator.start();
    await vi.waitFor(() => {
      expect(review).toHaveBeenCalledTimes(1);
    });
    coordinator.wake(ids.one);
    coordinator.wake(ids.two);
    coordinator.wake(ids.two);
    expect(review).toHaveBeenCalledTimes(1);
    first.resolve({ replayed: true, responseBody: {}, responseStatus: 200 });
    await vi.waitFor(() => {
      expect(review).toHaveBeenCalledTimes(2);
    });
    await vi.waitFor(() => {
      expect(find).toHaveBeenCalledTimes(1);
    });
    await coordinator.close();
    expect(review.mock.calls.map((call) => call[2].autoReviewRequestId)).toEqual([ids.one, ids.two]);
  });

  it("定向读取尚未返回时合并重复唤醒", async () => {
    const pending =
      deferred<Awaited<ReturnType<AutoReviewScanRepository["findUnsettledAutoReviewRequest"]>>>();
    const find = vi.fn(() => pending.promise);
    const review = vi.fn(noResult);
    const { coordinator } = setup(
      {
        listUnsettledAutoReviewRequests: () => Promise.resolve(empty()),
        findUnsettledAutoReviewRequest: find
      },
      review
    );
    coordinator.start();
    coordinator.wake(ids.one);
    await vi.waitFor(() => {
      expect(find).toHaveBeenCalledTimes(1);
    });
    coordinator.wake(ids.one);
    coordinator.wake(ids.one);
    pending.resolve({ kind: "item", item: item(ids.one) });
    await vi.waitFor(() => {
      expect(review).toHaveBeenCalledTimes(1);
    });
    await coordinator.close();
    expect(find).toHaveBeenCalledTimes(1);
  });

  it("关闭等待在途扫描，并阻止扫描返回后派发或处理新唤醒", async () => {
    const pending = deferred<AutoReviewScanPage>();
    const scan = vi.fn(() => pending.promise);
    const find = vi.fn(() => Promise.resolve(null));
    const review = vi.fn(noResult);
    const { coordinator } = setup(
      { listUnsettledAutoReviewRequests: scan, findUnsettledAutoReviewRequest: find },
      review
    );
    coordinator.start();
    await vi.waitFor(() => {
      expect(scan).toHaveBeenCalledTimes(1);
    });
    const closing = coordinator.close();
    coordinator.wake(ids.one);
    let done = false;
    void closing.then(() => {
      done = true;
    });
    await Promise.resolve();
    expect(done).toBe(false);
    pending.resolve({ items: [item(ids.one)], invalid: [], settled: [], nextCursor: null });
    await closing;
    expect(review).not.toHaveBeenCalled();
    expect(find).not.toHaveBeenCalled();
  });

  it("大量唤醒与扫描交替处理，原始分页尾部请求不饥饿", async () => {
    const firstPage = deferred<AutoReviewScanPage>();
    const scan = vi.fn(({ cursor }: { cursor?: string }) =>
      cursor === undefined
        ? firstPage.promise
        : Promise.resolve({ items: [item(ids.one)], invalid: [], settled: [], nextCursor: null })
    );
    const find = vi.fn(() => Promise.resolve(null));
    let wakesBeforeReview = -1;
    const review = vi.fn<ReviewerService["review"]>((...args) => {
      if (wakesBeforeReview === -1) wakesBeforeReview = find.mock.calls.length;
      return noResult(...args);
    });
    const { coordinator } = setup(
      { listUnsettledAutoReviewRequests: scan, findUnsettledAutoReviewRequest: find },
      review
    );
    coordinator.start();
    await vi.waitFor(() => {
      expect(scan).toHaveBeenCalledTimes(1);
    });
    for (let index = 0; index < 150; index += 1) coordinator.wake(createUuidV7());
    firstPage.resolve({ items: [], invalid: [], settled: [], nextCursor: "tail" });
    await vi.waitFor(() => {
      expect(review.mock.calls.length).toBeGreaterThanOrEqual(1);
    });
    expect(review.mock.calls[0]?.[2].autoReviewRequestId).toBe(ids.one);
    expect(scan.mock.calls.some(([input]) => input.cursor === "tail")).toBe(true);
    expect(wakesBeforeReview).toBeLessThan(10);
    await coordinator.close();
  });

  it("单项派发失败不阻断其他请求；下一周期从权威 workset 恢复", async () => {
    let retry = true;
    const scan = vi.fn(() =>
      Promise.resolve({
        items: retry ? [item(ids.one), item(ids.two)] : [],
        invalid: [],
        settled: [],
        nextCursor: null
      })
    );
    const review = vi
      .fn(noResult)
      .mockImplementationOnce(() => Promise.reject(new DomainError("system.dependency_unavailable")));
    const { coordinator, diagnostics } = setup(
      { listUnsettledAutoReviewRequests: scan, findUnsettledAutoReviewRequest: () => Promise.resolve(null) },
      review,
      50
    );
    coordinator.start();
    await vi.waitFor(() => {
      expect(review.mock.calls.length).toBeGreaterThanOrEqual(2);
    });
    await vi.waitFor(() => {
      expect(scan.mock.calls.length).toBeGreaterThanOrEqual(2);
    });
    retry = false;
    expect(diagnostics).toContainEqual({
      event: "auto_review.dispatch_failed",
      requestId: ids.one,
      tenantId: ids.tenant,
      code: "system.dependency_unavailable"
    });
    await coordinator.close();
  });

  it("close 同步停止接单并等待在途 dispatch；不会泄露异常正文", async () => {
    const first = deferred<Awaited<ReturnType<ReviewerService["review"]>>>();
    const review = vi.fn(() => first.promise);
    const scan = vi.fn(() =>
      Promise.resolve({
        items: [item(ids.one), item(ids.two)],
        invalid: [],
        settled: [],
        nextCursor: null
      })
    );
    const find = vi.fn(() => Promise.reject(new Error("secret body")));
    const { coordinator, diagnostics } = setup(
      { listUnsettledAutoReviewRequests: scan, findUnsettledAutoReviewRequest: find },
      review
    );
    coordinator.start();
    await vi.waitFor(() => {
      expect(review).toHaveBeenCalledTimes(1);
    });
    const closing = coordinator.close();
    coordinator.wake(ids.two);
    let done = false;
    void closing.then(() => {
      done = true;
    });
    await Promise.resolve();
    expect(done).toBe(false);
    first.resolve({ replayed: true, responseBody: {}, responseStatus: 200 });
    await closing;
    expect(review).toHaveBeenCalledTimes(1);
    expect(find).not.toHaveBeenCalled();
    expect(JSON.stringify(diagnostics)).not.toContain("secret");
    expect(coordinator.close()).toBe(closing);
  });

  it("扫描池关闭失败仍等待在途审核收敛并上报关闭失败", async () => {
    const pending = deferred<Awaited<ReturnType<ReviewerService["review"]>>>();
    const review = vi.fn(() => pending.promise);
    const source: AutoReviewScanSource = {
      withScan: (fn) =>
        fn({
          listUnsettledAutoReviewRequests: () =>
            Promise.resolve({ items: [item(ids.one)], invalid: [], settled: [], nextCursor: null }),
          findUnsettledAutoReviewRequest: () => Promise.resolve(null)
        }),
      close: () => Promise.reject(new Error("pool close failed"))
    };
    const coordinator = createAutoReviewCoordinator({
      settlementSource,
      scanSource: source,
      reviewerService: { review },
      onDiagnostic: () => undefined
    });
    coordinator.start();
    await vi.waitFor(() => {
      expect(review).toHaveBeenCalledTimes(1);
    });
    let finished = false;
    const closing = coordinator.close().then(
      () => {
        finished = true;
      },
      () => {
        finished = true;
      }
    );
    await Promise.resolve();
    expect(finished).toBe(false);
    pending.resolve({ replayed: true, responseBody: {}, responseStatus: 200 });
    await closing;
    await expect(coordinator.close()).rejects.toThrow("pool close failed");
  });

  it("扫描异常和定向读取异常仅输出安全错误码，周期扫描仍可恢复", async () => {
    const scan = vi.fn(() => Promise.resolve(empty())).mockRejectedValueOnce(new Error("secret scan"));
    const find = vi.fn(() => Promise.reject(new Error("secret wake")));
    const { coordinator, diagnostics } = setup(
      { listUnsettledAutoReviewRequests: scan, findUnsettledAutoReviewRequest: find },
      noResult,
      50
    );
    coordinator.start();
    coordinator.wake(ids.one);
    await vi.waitFor(() => {
      expect(diagnostics.length).toBeGreaterThanOrEqual(2);
    });
    await vi.waitFor(() => {
      expect(scan.mock.calls.length).toBeGreaterThanOrEqual(2);
    });
    expect(JSON.stringify(diagnostics)).not.toContain("secret");
    await coordinator.close();
  });
});
