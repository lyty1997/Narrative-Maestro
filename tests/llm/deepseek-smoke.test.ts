/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：DeepSeek 真 key 流式 smoke——手动 opt-in 验证真实 adapter 出 token，默认跳过、CI 不触网。
 */

/**
 * #17 DoD「DeepSeek adapter SSE streaming 可用 + 出输入输出证据」的真 key 手动验证。
 *
 * 默认**跳过**（describe.skipIf）：仅当同时设 `LLM_DEEPSEEK_SMOKE=1` 且提供 `DEEPSEEK_API_KEY` 才运行，
 * 故 CI（无这两个 env）永不触网、不消耗额度。key 就绪（运维 W1）后本机手跑：
 *   LLM_DEEPSEEK_SMOKE=1 DEEPSEEK_API_KEY=sk-... npx vitest run tests/llm/deepseek-smoke.test.ts
 * 把流式输出与终态 usage 贴回 issue #17 作证据。
 *
 * 计量走内存替身（makeUsageTestStore）——真 PG 计量已由 tests/db-integration/llm-gateway-metering.test.ts 覆盖；
 * 本 smoke 只证「真实 DeepSeek 流式 + usage 解析」。价表为 smoke 占位价（非生产计费口径），仅用于跑通计量公式。
 */
import { describe, expect, it } from "vitest";

import { createLlmGateway, loadLlmConfigFromEnv } from "@narrative-maestro/llm";
import type {
  LlmGatewayRequest,
  MeteredLlmCallDeps,
  MeteringContext,
  ModelPricingTable
} from "@narrative-maestro/llm";
import { createUuidV7 } from "@narrative-maestro/shared";

import { IDS, makeUsageTestStore } from "./test-helpers.ts";

const SMOKE_ENABLED =
  process.env["LLM_DEEPSEEK_SMOKE"] === "1" && (process.env["DEEPSEEK_API_KEY"] ?? "").length > 0;

describe.skipIf(!SMOKE_ENABLED)("DeepSeek 真 key 流式 smoke（手动 opt-in）", () => {
  it("callStream 出真实 token 且终态 usage 落账", async () => {
    const config = loadLlmConfigFromEnv(process.env);
    expect(config.deepseek).not.toBeNull(); // 门禁已保证有 key，这里断言 loader 也解析到了。

    const store = makeUsageTestStore();
    // smoke 占位价（非生产计费）：只为跑通「token × 单价」公式，让计量公式不因缺登记 fail-fast。
    const pricing: ModelPricingTable = {
      [config.defaultModel]: { inputPerToken: 1, outputPerToken: 2 }
    };
    const metering: Omit<MeteredLlmCallDeps, "provider"> = {
      withTenantTransaction: store.withTenantTransaction,
      pricing,
      providerCostMultiplier: () => 1,
      clock: { now: () => new Date("2026-07-19T00:00:00.000Z") },
      currency: "CNY"
    };
    const gateway = createLlmGateway({ config, metering });

    const request: LlmGatewayRequest = {
      taskId: createUuidV7(),
      taskKind: "writer_chapter_draft",
      messages: [{ role: "user", content: "用一句话介绍你自己。" }],
      inputTokensEstimate: 20,
      maxOutputTokens: 200,
      traceId: createUuidV7()
    };
    const meterCtx: MeteringContext = {
      tenantId: IDS.tenant,
      userId: IDS.user,
      projectId: null,
      chapterId: null
    };

    let streamed = "";
    const result = await gateway.callStream(meterCtx, request, {
      onEvent: (event) => {
        if (event.type === "content") streamed += event.text;
      }
    });

    // 证据（手动运行时打印，便于贴回 issue）。
    process.stdout.write(`\n[deepseek-smoke] content=${JSON.stringify(result.content)}\n`);
    process.stdout.write(`[deepseek-smoke] usageEvents=${JSON.stringify(store.events)}\n`);

    expect(result.content.length).toBeGreaterThan(0);
    expect(streamed).toBe(result.content); // 流式增量拼接 == 终态内容。
    expect(result.usageEventIds).toHaveLength(1);
    expect(store.events).toHaveLength(1);
    const [event] = store.events;
    expect(event?.status).toBe("succeeded");
    expect(event?.inputTokens).toBeGreaterThan(0);
    expect(event?.outputTokens).toBeGreaterThan(0);
  }, 60_000);
});
