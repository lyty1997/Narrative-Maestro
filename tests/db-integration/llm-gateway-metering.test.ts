/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：用真实 PostgreSQL 验证 LlmGateway.callStream → SSE 映射 → 计量写入 llm_usage_events 的端到端链路。
 */

/**
 * A.12 #17 I/O 证据（真 PG）：`createLlmGateway` 装配 mock provider + 真 `withTenantTransaction`，跑通
 *   callStream → 实时 delta → WriterSseMapper 严格递增 wire chunk → meteredLlmStream 落 llm_usage_events。
 * 覆盖：① 幸福路径（单 attempt 成功，usage 行持久化 + 成本正确 + SSE 序列合法）；
 *      ② retry 路径（首个 attempt rate_limited 且无输出 → 重试成功；两条 usage 行都落库——失败也记账）。
 * 需 docker PG + db:migrate + db:roles，用 `pnpm test:db` 跑；自隔离：每用例造全新 tenant/user/project。
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import {
  buildSystemDb,
  buildTenantDb,
  createDbClient,
  createPgTransactions,
  loadDbPoolConfigFromEnv
} from "@narrative-maestro/core";
import type {
  DbClient,
  ProjectInsert,
  WithSystemTransaction,
  WithTenantTransaction
} from "@narrative-maestro/core";
import { createLlmGateway, MockLlmProvider } from "@narrative-maestro/llm";
import type {
  LlmGatewayRequest,
  LlmGatewayStreamEvent,
  MeteredLlmCallDeps,
  MeteringContext
} from "@narrative-maestro/llm";
import { createUuidV7 } from "@narrative-maestro/shared";

import { WriterSseMapper, encodeWriterSseChunk } from "../../apps/api/src/lib/wire/llm-stream-mapper.ts";
import { providerResult, TEST_PRICING } from "../llm/test-helpers.ts";

let client: DbClient;
let withTenantTransaction: WithTenantTransaction;
let withSystemTransaction: WithSystemTransaction;

beforeAll(async () => {
  client = await createDbClient(loadDbPoolConfigFromEnv(process.env));
  const tx = createPgTransactions({ client, buildTenantDb, buildSystemDb });
  withTenantTransaction = tx.withTenantTransaction;
  withSystemTransaction = tx.withSystemTransaction;
});

afterAll(async () => {
  await client.close();
});

interface SeededProject {
  readonly tenantId: string;
  readonly userId: string;
  readonly projectId: string;
}

// 造 user（裸 SQL）+ tenant（走 tenant repo bootstrap）+ project（计量归因需真实 project FK）。
async function seedProject(): Promise<SeededProject> {
  const userId = createUuidV7();
  const tenantId = createUuidV7();
  const projectId = createUuidV7();
  await client.system`insert into users (id, email) values (${userId}, ${`${userId}@test.local`})`;
  await withSystemTransaction(async (sys) => {
    await sys.tenants.insertTenantWithOwner({
      id: tenantId,
      name: `t-${tenantId.slice(0, 8)}`,
      ownerUserId: userId
    });
  });
  const insert: ProjectInsert = {
    id: projectId,
    tenantId,
    title: "计量证据项目",
    templateId: "xuanhuan",
    guidanceLevel: "balanced",
    autoAdvance: false,
    monthlyCostLimitMicrounits: 30_000_000,
    gitRepoPath: `repos/${projectId}`
  };
  await withTenantTransaction({ tenantId, userId }, (db) => db.projects.insertProject(insert));
  return { tenantId, userId, projectId };
}

// 计量依赖：真 withTenantTransaction（写真 PG）+ 测试价表（TEST_PRICING 含 deepseek-v4-flash）+ 固定时钟。
function meteringDepsFor(): Omit<MeteredLlmCallDeps, "provider"> {
  return {
    withTenantTransaction,
    pricing: TEST_PRICING,
    providerCostMultiplier: () => 1,
    clock: { now: () => new Date("2026-07-18T12:00:00.000Z") },
    currency: "CNY"
  };
}

function meterCtxFor(seed: Readonly<SeededProject>): MeteringContext {
  return { tenantId: seed.tenantId, userId: seed.userId, projectId: seed.projectId, chapterId: null };
}

function requestFor(): LlmGatewayRequest {
  return {
    taskId: createUuidV7(),
    taskKind: "writer_chapter_draft",
    messages: [{ role: "user", content: "写第一章" }],
    inputTokensEstimate: 100,
    maxOutputTokens: 2_000,
    traceId: createUuidV7()
  };
}

interface UsageRow {
  readonly status: string;
  readonly cost: number;
  readonly modelUsed: string;
  readonly provider: string;
  readonly tenantId: string;
  readonly projectId: string | null;
}

// 回读证据：按成本升序取该 task 的所有 usage 行（bigint 列 postgres.js 回读为 string，Number() 收窄）。
async function readUsageRows(taskId: string): Promise<readonly UsageRow[]> {
  const rows = await client.system<
    {
      status: string;
      cost_microunits: string;
      model_used: string;
      provider: string;
      tenant_id: string;
      project_id: string | null;
    }[]
  >`
    select status, cost_microunits, model_used, provider, tenant_id, project_id
    from llm_usage_events
    where task_id = ${taskId}
    order by cost_microunits`;
  return rows.map((row) => ({
    status: row.status,
    cost: Number(row.cost_microunits),
    modelUsed: row.model_used,
    provider: row.provider,
    tenantId: row.tenant_id,
    projectId: row.project_id
  }));
}

describe("LlmGateway.callStream 真 PG 计量证据（#17）", () => {
  it("幸福路径：mock 流式 → SSE 严格递增 → usage 落 llm_usage_events + 成本正确", async () => {
    const seed = await seedProject();
    const provider = new MockLlmProvider(
      "mock",
      (request) => providerResult(request, { content: "第一段第二段" }),
      (request) => ({
        deltas: [
          { type: "thinking", text: "构思", redacted: false },
          { type: "content", text: "第一段" },
          { type: "content", text: "第二段" }
        ],
        result: providerResult(request, { content: "第一段第二段" })
      })
    );
    const gateway = createLlmGateway({
      config: { deepseek: null, defaultModel: "deepseek-v4-flash" },
      metering: meteringDepsFor(),
      mockProvider: provider
    });

    const request = requestFor();
    const mapper = new WriterSseMapper({
      traceId: request.traceId,
      requestId: createUuidV7(),
      taskId: request.taskId,
      clock: { now: () => new Date("2026-07-18T12:00:00.000Z") }
    });
    const events: LlmGatewayStreamEvent[] = [];
    const wireLines: string[] = [];

    const result = await gateway.callStream(meterCtxFor(seed), request, {
      onEvent: (event) => {
        events.push(event);
        wireLines.push(encodeWriterSseChunk(mapper.fromGatewayEvent(event)));
      }
    });

    // 终态：内容与 provider 一致，单 attempt 成功，返回 1 个 usageEventId。
    expect(result.content).toBe("第一段第二段");
    expect(result.attempts).toHaveLength(1);
    expect(result.usageEventIds).toHaveLength(1);

    // SSE 序列：progress(calling_provider) → progress(streaming) → thinking → content×2 → usage，全严格递增。
    wireLines.push(
      encodeWriterSseChunk(
        mapper.done({ completion_status: "succeeded", usage_event_ids: [...result.usageEventIds] })
      )
    );
    expect(events.map((event) => event.type)).toEqual([
      "progress",
      "progress",
      "thinking",
      "content",
      "content",
      "usage"
    ]);
    expect(wireLines).toHaveLength(7);
    expect(wireLines.every((line) => line.startsWith("data: ") && line.endsWith("\n\n"))).toBe(true);

    // 输出证据：计量行真的落 PG（select 回读），成本 = 100×2 + 20×6 + 10×0.1×2 = 322 微货币。
    const usageRows = await readUsageRows(request.taskId);
    expect(usageRows).toHaveLength(1);
    expect(usageRows[0]).toMatchObject({
      status: "succeeded",
      cost: 322,
      modelUsed: "deepseek-v4-flash",
      provider: "mock",
      tenantId: seed.tenantId,
      projectId: seed.projectId
    });
  });

  it("retry 路径：首个 attempt rate_limited 无输出 → 重试成功；两条 usage 行都落库（失败也记账）", async () => {
    const seed = await seedProject();
    let attemptCount = 0;
    const provider = new MockLlmProvider(
      "mock",
      (request) => providerResult(request),
      (request) => {
        attemptCount += 1;
        if (attemptCount === 1) {
          // 首个 attempt：无 delta（无语义输出）+ 终态 rate_limited → Gateway pre-output 重试。usage 仍记账（input 100）。
          return {
            deltas: [],
            result: providerResult(request, {
              status: "failed",
              errorCode: "llm.rate_limited",
              content: "",
              usage: { inputTokens: 100, outputTokens: 0, cacheHitTokens: 0, cacheCreationTokens: 0 }
            })
          };
        }
        return {
          deltas: [{ type: "content", text: "重试成功正文" }],
          result: providerResult(request, { content: "重试成功正文" })
        };
      }
    );
    const gateway = createLlmGateway({
      config: { deepseek: null, defaultModel: "deepseek-v4-flash" },
      metering: meteringDepsFor(),
      mockProvider: provider,
      // 免真实 1s 退避，保持测试快。
      sleep: () => Promise.resolve()
    });

    const request = requestFor();
    const result = await gateway.callStream(meterCtxFor(seed), request, {
      onEvent: () => undefined
    });

    expect(attemptCount).toBe(2);
    expect(result.content).toBe("重试成功正文");
    expect(result.attempts.map((attempt) => attempt.outcome)).toEqual(["retriable_error", "succeeded"]);
    expect(result.usageEventIds).toHaveLength(2);

    // 两条 usage 行按成本升序：失败 attempt 100×2=200，成功 attempt 322。
    const usageRows = await readUsageRows(request.taskId);
    expect(usageRows).toHaveLength(2);
    expect(usageRows.map((row) => row.status)).toEqual(["failed", "succeeded"]);
    expect(usageRows.map((row) => row.cost)).toEqual([200, 322]);
  });
});
