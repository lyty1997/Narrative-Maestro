/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：163 按既有持久队列核对到期轮次，断线后只读查回已派发的原号。
 */
import { setTimeout as pause } from "node:timers/promises";
import { confirmRound, runControllerRound } from "./controller-round.ts";
import type { SoakQueue } from "./lab-controller.ts";
import type { SoakStep } from "./lab-soak.ts";

type ReadSide = Omit<Parameters<typeof confirmRound>[0], "queue" | "signal">;
type DispatchSide = Omit<Parameters<typeof runControllerRound>[0], "queue" | "signal">;
interface Plan {
  resume(request: string): ReadSide;
  select(step: SoakStep): DispatchSide;
}

// 选择只读本地固定材料。预扣、开始和结算仍须分别通过实时复核，不能从轮序推断已授权。
export async function runControllerSchedule(queue: SoakQueue, signal: AbortSignal, plan: Plan) {
  for (;;) {
    signal.throwIfAborted();
    const { state, waitMs } = queue.nextTurn();
    if (state.stop) return state;
    if (state.pending) {
      // 尚无派发证据时不能补发。结算查回不要求私钥、Windows 链路或新的停机命令。
      if (state.pending.started === null) return state;
      const original = plan.resume(state.pending.request);
      const verified = await confirmRound({
        queue,
        signal,
        writer: original.writer,
        policy: () => original.policy(),
        command: (action) => original.command(action)
      });
      if (!verified) return queue.inspect();
      continue;
    }
    if (!state.next) return state;
    if (waitMs) {
      await pause(waitMs, undefined, { signal });
      continue;
    }
    const site = plan.select(state.next);
    const completed = await runControllerRound({
      queue,
      signal,
      writer: site.writer,
      desktop: site.desktop,
      key: site.key,
      policy: () => site.policy(),
      command: (action) => site.command(action)
    });
    if (!completed) return queue.inspect();
  }
}
