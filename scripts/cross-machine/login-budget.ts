/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：给单个测试作者的串行工作台登录留足限流额度，跨网关和 API 重启保持同一预算。
 */

import { setTimeout as delay } from "node:timers/promises";
import { guard } from "./lab.ts";

// 对应 /api/auth/login 的账号、设备双桶。每轮都是空实例，五次突发后每 12 秒补一次。
// 只累积两次已结束的交互之间的等待，不猜请求到达时间，不补发错误或未知结果。
export function loginBudget(now = () => performance.now(), wait = (ms: number) => delay(ms)) {
  const interval = 60000 / 5;
  let credit = 60000;
  let last = now();
  let busy = false;
  return async function attempt(action: () => Promise<void>) {
    guard(!busy);
    busy = true;
    try {
      for (;;) {
        const elapsed = now();
        credit = Math.min(60000, credit + (elapsed - last));
        last = elapsed;
        if (credit >= interval) break;
        await wait(Math.ceil(interval - credit));
      }
      credit -= interval;
      await action();
    } finally {
      last = now();
      busy = false;
    }
  };
}
