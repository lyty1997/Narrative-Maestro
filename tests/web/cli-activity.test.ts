/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：用统一的可控时钟对照多标签、边界活动与中止后的迟到任务。
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { blocked } from "../helpers/draft-sync.ts";
import {
  decideActivity,
  createActivityTimer,
  type ActivityStamp,
  type ActivityDecision
} from "../../apps/web/src/features/cli/activity-timer.ts";

const start = Date.UTC(2026, 11, 21, 2);
const hour = 3600000;
function example() {
  let stamp: ActivityStamp | undefined;
  const times: number[] = [];
  const failed = vi.fn();
  const claim = (input: number, deadline: number, due: number): Promise<ActivityDecision> => {
    const result = decideActivity(stamp, input, deadline, Date.now(), due);
    if (result.kind === "send") stamp = result.stamp;
    return Promise.resolve(result);
  };
  const tab = (deadline = start + hour, reserve = claim) => {
    const controller = new AbortController();
    const timer = createActivityTimer({
      deadline,
      signal: controller.signal,
      claim: reserve,
      report: () => {
        times.push(Date.now() - start);
      },
      failed
    });
    return {
      ...timer,
      stop: () => {
        controller.abort();
      }
    };
  };
  return { tab, times, failed };
}
const advance = async (ms: number) => vi.advanceTimersByTimeAsync(ms);
describe("按每份原授权合并，不保存排队的输入", () => {
  beforeEach(() => {
    vi.useFakeTimers({ now: start });
  });
  afterEach(() => {
    vi.useRealTimers();
  });
  it("只有输入才写。持续写作两小时，末次输入在下个窗口只发一次", async () => {
    const { tab, times } = example();
    const writer = tab();
    for (let i = 0; i <= 7201; i++) {
      if (i % 30 === 0) writer.setDeadline(Date.now() + hour);
      writer.input();
      await advance(1000);
    }
    await advance(hour);
    expect(times).toEqual(Array.from({ length: 242 }, (_, n) => n * 30000));
    expect(vi.getTimerCount()).toBe(0);
  });
  it("同一登录的标签共同限频，其他授权独立，停止输入后没有心跳", async () => {
    const { tab, times } = example();
    const a = tab(),
      b = tab(),
      other = example();
    a.input();
    await advance(20);
    b.input();
    await advance(20000);
    a.input();
    other.tab().input();
    await advance(9979);
    expect(times).toEqual([0]);
    await advance(1);
    expect(times).toEqual([0, 30000]);
    expect(other.times).toEqual([20020]);
    await advance(hour);
    expect(times).toHaveLength(2);
  });
  it("按末次计划时刻区分短暂调度延迟和错过整个窗口", async () => {
    for (const lag of [3000, 30000]) {
      vi.setSystemTime(start);
      const { tab, times } = example();
      const a = tab();
      a.input();
      await advance(1000);
      a.input();
      await advance(1);
      vi.setSystemTime(Date.now() + lag);
      await advance(28999);
      expect(times).toEqual(lag === 3000 ? [0, 33000] : [0]);
      a.stop();
    }
  });
  it("临近截止时立即发送，但同一截止点重复输入不重复抢发", async () => {
    const { tab, times } = example();
    const a = tab(start + 32000),
      b = tab(start + 32000);
    a.input();
    await advance(2500);
    b.input();
    await advance(1);
    a.input();
    await advance(24999);
    expect(times).toEqual([0, 2500]);
    a.stop();
    b.stop();
    expect(vi.getTimerCount()).toBe(0);
  });
  it("到达原截止，即使唤醒查询还在路上也不再发送", async () => {
    const { tab, times } = example();
    const a = tab(start + 30000);
    a.input();
    await advance(1000);
    a.input();
    await advance(29000);
    a.input();
    await advance(1);
    expect(times).toEqual([0]);
    expect(vi.getTimerCount()).toBe(0);
  });
  it("离线、撤回、换书和交接时取消尾次，迟到的锁也不能写", async () => {
    const { tab, times } = example();
    const a = tab();
    a.input();
    await advance(1);
    a.input();
    await advance(1);
    a.stop();
    const gate = blocked<ActivityDecision>();
    const b = tab(start + hour, () => gate.promise);
    b.input();
    b.stop();
    gate.finish({ kind: "send", stamp: { at: Date.now(), urgent: null } });
    await advance(hour);
    expect(times).toEqual([0]);
    expect(vi.getTimerCount()).toBe(0);
  });
  it("唤醒时丢弃旧输入，读取失败不会自发重试", async () => {
    const { tab, times, failed } = example();
    const a = tab();
    a.input();
    await advance(5);
    a.input();
    await advance(5);
    vi.setSystemTime(start + hour);
    await advance(31000);
    expect(times).toEqual([0]);
    const b = tab(start + 2 * hour, () => Promise.reject(new Error("锁不可用")));
    b.input();
    await advance(hour);
    expect(times).toHaveLength(1);
    expect(failed).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });
});
