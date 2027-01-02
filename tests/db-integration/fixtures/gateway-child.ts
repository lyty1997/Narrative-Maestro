/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：独立进程向回环替身派发，父进程在收到请求后终止本进程。
 */
import { z } from "zod";
import {
  buildSystemDb,
  buildTenantDb,
  createDbClient,
  createPgTransactions,
  loadDbPoolConfigFromEnv
} from "@narrative-maestro/core";
import { createLlmGateway } from "@narrative-maestro/llm";
import { UuidSchema } from "@narrative-maestro/shared";

if (!process.send || process.env.NODE_ENV !== "test") throw new Error("仅可由网关测试启动");
process.on("disconnect", () => process.exit(1));
const job = z
  .strictObject({
    port: z.number().int().positive().max(65535),
    tenantId: UuidSchema,
    userId: UuidSchema,
    projectId: UuidSchema,
    taskId: UuidSchema,
    traceId: UuidSchema,
    requestId: UuidSchema
  })
  .parse(await new Promise<unknown>((resolve) => process.once("message", resolve)));
const client = await createDbClient(loadDbPoolConfigFromEnv(process.env));
try {
  const { withTenantTransaction } = createPgTransactions({ client, buildSystemDb, buildTenantDb });
  const rates = { inputPerToken: 1, cacheHitPerToken: 0.02, outputPerToken: 4 };
  const gateway = createLlmGateway({
    config: {
      defaultModel: "deepseek-flash",
      deepseek: {
        apiKey: "loopback-placeholder",
        baseUrl: "http://127.0.0.1:" + String(job.port),
        timeoutMs: 10000
      }
    },
    metering: {
      withTenantTransaction,
      pricing: {},
      providerCostMultiplier: () => 1.25,
      clock: { now: () => new Date("2026-12-16T08:59:59+08:00") },
      currency: "CNY",
      flashTariff: { version: "dec16", calendar: { "2026-12-16": "regular" }, peak: rates, standard: rates }
    }
  });
  await gateway.callStream(
    { tenantId: job.tenantId, userId: job.userId, projectId: job.projectId, chapterId: null },
    {
      requestId: job.requestId,
      taskId: job.taskId,
      traceId: job.traceId,
      model: "deepseek-v4-flash",
      taskKind: "writer_chapter_draft",
      messages: [{ role: "user", content: "只作回放" }],
      inputTokensEstimate: 7,
      maxOutputTokens: 48
    },
    { onEvent: () => undefined }
  );
} finally {
  await client.close();
}
