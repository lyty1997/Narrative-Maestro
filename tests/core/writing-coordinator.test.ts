/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：验证后台分页恢复、唤醒合并、单项故障隔离与停机回收。
 */

import { expect, it, vi } from "vitest";
import { createWritingCoordinator, type WritingJob } from "@narrative-maestro/core";
import { createUuidV7 } from "@narrative-maestro/shared";
import { createBarrier } from "../db-integration/director-fakes.ts";

const job = (): WritingJob => ({
  tenantId: createUuidV7(),
  userId: createUuidV7(),
  writerTaskId: createUuidV7()
});
it("启动分页、扫描中多次唤醒合并，单项失败不妨碍后续任务", async () => {
  const first = Array.from({ length: 20 }, job),
    last = job(),
    gate = createBarrier(),
    end = createBarrier();
  const scan = vi.fn().mockResolvedValueOnce(first).mockResolvedValueOnce([last]).mockResolvedValue([]);
  const log = vi.fn();
  const seen: WritingJob[] = [];
  const coordinator = createWritingCoordinator({
    scan,
    onError: log,
    async execute(task) {
      seen.push(task);
      if (task === first[0]) await gate.wait();
      if (task === first[1]) throw new Error("单项异常");
      if (task === last) await end.wait();
    }
  });
  try {
    coordinator.start();
    coordinator.start();
    await gate.entered;
    coordinator.wake();
    coordinator.wake();
    expect(scan).toHaveBeenCalledTimes(1);
    gate.release();
    await end.entered;
    expect(seen).toEqual([...first, last]);
    expect(log).toHaveBeenCalledWith("execute", first[1]?.writerTaskId);
    end.release();
    await vi.waitFor(() => {
      expect(scan).toHaveBeenCalledTimes(3);
    });
    expect(scan.mock.calls).toEqual([
      [null, 20],
      [first.at(-1)?.writerTaskId, 20],
      [null, 20]
    ]);
  } finally {
    gate.release();
    end.release();
    await coordinator.close();
  }
});
it("停止接单先中断，等在途操作结束再关闭，不再处理中途到达的唤醒", async () => {
  const block = createBarrier();
  let aborted = false,
    drained = false;
  const run = vi.fn(async (_job: WritingJob, signal: AbortSignal) => {
    signal.addEventListener(
      "abort",
      () => {
        aborted = true;
      },
      { once: true }
    );
    await block.wait();
  });
  const c = createWritingCoordinator({
    scan: () => Promise.resolve([job(), job()]),
    execute: run,
    onError: vi.fn()
  });
  c.start();
  await block.entered;
  const done = c.close().then(() => {
    drained = true;
  });
  c.wake();
  c.start();
  expect(aborted).toBe(true);
  expect(drained).toBe(false);
  block.release();
  await done;
  expect(run).toHaveBeenCalledTimes(1);
});
it("扫描失败后下一轮仍能处理，关闭清除周期唤醒", async () => {
  vi.useFakeTimers();
  const scan = vi.fn().mockRejectedValueOnce(new Error("查询中断")).mockResolvedValue([]),
    onError = vi.fn();
  const c = createWritingCoordinator({ scan, execute: vi.fn(), onError });
  try {
    c.start();
    await vi.advanceTimersByTimeAsync(30000);
    expect(onError).toHaveBeenCalledWith("scan");
    expect(scan).toHaveBeenCalledTimes(2);
    await c.close();
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    await c.close();
    vi.useRealTimers();
  }
});
