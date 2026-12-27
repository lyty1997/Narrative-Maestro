/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：只登记已发时间和临近到期的去重标记，不持久化操作、作品或登录身份。
 */

import { z } from "zod";
import { updateStamps } from "./activity-cache.ts";
import { decideActivity, interval, type ActivityDecision } from "./activity-timer.ts";

const stamps = z.record(
  z.string().regex(/^[a-f0-9]{64}$/u),
  z.strictObject({ at: z.int(), urgent: z.int().nullable() })
);

async function tagOf(epoch: string, scope: string, id: string): Promise<string> {
  const input = new TextEncoder().encode([epoch, scope, id].join("/"));
  const digest = await crypto.subtle.digest("SHA-256", input);
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
}

export function reserveActivity(
  epoch: string,
  scope: string,
  id: string,
  signal: AbortSignal,
  check: () => void
): (input: number, deadline: number, due: number) => Promise<ActivityDecision> {
  let tag: string | undefined;
  return async (input, deadline, due) => {
    const ref = (tag ??= await tagOf(epoch, scope, id));
    return updateStamps(AbortSignal.any([signal, AbortSignal.timeout(interval)]), (saved, put) => {
      check();
      const now = Date.now();
      const all = stamps.parse(saved ?? {});
      // 标签页的时钟可能相差几毫秒。略早的读取同样要尊重刚在另一个标签登记的发送。
      const slots = Object.fromEntries(
        Object.entries(all).filter(([, { at }]) => Math.abs(now - at) <= interval)
      );
      const decision = decideActivity(slots[ref], input, deadline, now, due);
      if (decision.kind === "send") {
        slots[ref] = decision.stamp;
        put(slots);
      }
      return decision;
    });
  };
}
