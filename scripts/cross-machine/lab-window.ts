/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：用两种本机时钟约束受管请求、单次问答和签名中的剩余许可。
 */
import { uptime } from "node:os";
import { guard } from "./lab.ts";

export const normalMs = 30_000;
export const startMs = 300_000;
export const startCheckMs = 120_000;

function sample() {
  return { tick: performance.now(), boot: uptime() * 1000 };
}

// 定时器只能唤醒等待。每个交付点还要计入同步阻塞与休眠，不比较两台机器的时钟。
export function labClock() {
  const origin = sample();
  let last = origin;
  const now = () => {
    const current = sample();
    guard(current.tick >= last.tick && current.boot >= last.boot);
    last = current;
    return current;
  };
  function window(ms: number, margin = 0, from = origin) {
    let tick = from.tick + ms;
    let boot = from.boot + ms - margin;
    const remaining = () => {
      const current = now();
      const left = Math.min(tick - current.tick, boot - current.boot);
      guard(left > 0);
      return left;
    };
    // 远端只给出相对余量，从本次发问之前开始扣减，保留一秒开机时钟粒度。
    // 后续签名可以收紧截止点，不能续期或把已等过的时间再扣一次。
    const tighten = (sent: typeof origin, left: number) => {
      tick = Math.min(tick, sent.tick + left);
      boot = Math.min(boot, sent.boot + left - 1000);
      remaining();
    };
    return { remaining, tighten };
  }
  return { now, window };
}

export function dispatchBudget(action: "stage" | "start", clock = labClock()) {
  const startup = action === "start";
  const total = startup ? clock.window(startMs) : clock.window(normalMs, 1000);
  function challenge() {
    total.remaining();
    const sent = clock.now();
    const turn = clock.window(startup ? startCheckMs : normalMs, 0, sent);
    return {
      remaining: () => Math.min(turn.remaining(), total.remaining()),
      bind: (ms: number) => {
        total.tighten(sent, ms);
        turn.remaining();
      }
    };
  }
  return { remaining: total.remaining, challenge };
}
