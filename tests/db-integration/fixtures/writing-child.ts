/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：让独立进程在派发、回包和入账之间停留，使用真实的应用池、租约与计数模拟。
 */

import { z } from "zod";
import { UuidSchema } from "@narrative-maestro/shared";
import {
  buildSystemDb,
  buildTenantDb,
  createDbClient,
  createPgTransactions,
  executeWriting,
  loadDbPoolConfigFromEnv
} from "@narrative-maestro/core";
import { LlmProviderError } from "@narrative-maestro/llm";
import { openProposals } from "../writer-proposal-fixture.ts";

const input = z.strictObject({
  job: z.strictObject({ tenantId: UuidSchema, userId: UuidSchema, writerTaskId: UuidSchema }),
  mode: z.enum(["before", "during", "after", "disconnect", "normal", "cost"])
});

const receive = () =>
  new Promise<unknown>((resolve) =>
    process.once("message", (value: unknown) => {
      resolve(value);
    })
  );
async function main() {
  const message = await receive();
  const { job, mode } = input.parse(message);
  const db = await createDbClient(loadDbPoolConfigFromEnv(process.env));
  try {
    const { withTenantTransaction: tx } = createPgTransactions({ client: db, buildSystemDb, buildTenantDb });
    const proposals = await openProposals();
    try {
      const barrier = async (at: string) => {
        if (mode !== at) return;
        const done = receive();
        process.send?.("blocked");
        const reply = await done;
        if (reply !== "resume") throw new Error("无效的测试指令");
      };
      await executeWriting(
        proposals.runtime(
          tx,
          { getVersion: () => Promise.reject(new Error("进程样书不取文件")) },
          {
            beforeProvider: () => barrier("before"),
            async provider() {
              process.send?.("called");
              if (mode === "disconnect")
                throw new LlmProviderError("未收到首字", { code: "llm.network_error", retryable: true });
              if (mode === "cost")
                return {
                  usage: { inputTokens: 2, outputTokens: 17000, cacheHitTokens: 0, cacheCreationTokens: 0 }
                };
              await barrier("during");
              return {};
            },
            afterMeter: () => barrier("after")
          }
        ),
        job
      );
    } finally {
      await proposals.close();
    }
  } finally {
    await db.close();
  }
}
if (!process.send) throw new Error("只能通过独立进程测试入口执行");
process.on("disconnect", () => process.exit(1));
await main();
process.removeAllListeners("disconnect");
process.disconnect?.();
