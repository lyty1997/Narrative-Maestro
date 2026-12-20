/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：让模拟 Writer 经过真实网关和两级计量，并固定可观察的进程屏障。
 */

import {
  createChapterStreamLeaseService,
  createContentSafetyService,
  createValkeyClient,
  executeWriting,
  loadValkeyConfigFromEnv,
  type ChapterService,
  type WritingJob,
  type WithTenantTransaction,
  type WritingExecutionDeps
} from "@narrative-maestro/core";
import {
  createLlmGateway,
  MockLlmProvider,
  type LlmProviderRequest,
  type LlmProviderResult
} from "@narrative-maestro/llm";
import { writingGateway } from "../../apps/api/src/lib/writing-gateway.ts";
import { toChapterConflictCurrent } from "../../apps/api/src/lib/wire/chapter-mapper.ts";
import { writingFixture, writingBook } from "./writing-fixture.ts";
import type { AuthorFixture } from "./author-fixture.ts";

export const candidate = "铜锁落下。守门人抬头看了看天。";
export interface ProposalOptions {
  readonly content?: string;
  readonly provider?: (request: Readonly<LlmProviderRequest>) => Promise<Partial<LlmProviderResult>>;
  readonly beforeProvider?: () => Promise<void>;
  readonly afterMeter?: () => Promise<void>;
  readonly clock?: () => Date;
}
export async function openProposals() {
  const client = await createValkeyClient(loadValkeyConfigFromEnv(process.env), {
    logger: { info: () => undefined, warn: () => undefined, error: () => undefined }
  });
  const leases = createChapterStreamLeaseService({ client, purpose: "writer-proposal" });
  const inputs: LlmProviderRequest[] = [];
  function runtime(
    tx: WithTenantTransaction,
    chapters: Pick<ChapterService, "getVersion">,
    opts: ProposalOptions = {}
  ): WritingExecutionDeps {
    const model = "mock-writer";
    const gateway = writingGateway(
      createLlmGateway({
        config: { defaultModel: model, deepseek: null },
        mockProvider: new MockLlmProvider("mock_writer", async (request) => {
          inputs.push(request);
          const override = await opts.provider?.(request);
          return {
            callId: request.callId,
            model: request.model,
            providerRequestId: null,
            content: opts.content ?? candidate,
            usage: { inputTokens: 26, outputTokens: 12, cacheHitTokens: 0, cacheCreationTokens: 0 },
            status: "succeeded",
            errorCode: null,
            finishReason: "stop",
            contextCapacity: { used: 38, limit: 128000, utilization: 38 / 128000 },
            ...override
          };
        }),
        metering: {
          withTenantTransaction: tx,
          pricing: { [model]: { inputPerToken: 0, outputPerToken: 0 } },
          providerCostMultiplier: () => 1,
          resolveUserTimezone: (ctx) => tx(ctx, (db) => db.tenantMembers.billingTimezone()),
          resolveChapterProjectId: (ctx, id) =>
            tx(ctx, async (db) => (await db.chapters.findChapterById(id))?.projectId ?? null),
          clock: { now: opts.clock ?? (() => new Date()) },
          currency: "CNY"
        }
      })
    );
    return {
      withTenantTransaction: tx,
      leases,
      sources: { chapterService: chapters, toChapterConflictCurrent },
      gateway: {
        plan: () => gateway.plan(),
        async write(input) {
          await opts.beforeProvider?.();
          const result = await gateway.write(input);
          await opts.afterMeter?.();
          return result;
        }
      },
      contentSafetyService: createContentSafetyService([
        { term: "示例拦截词", category: "fixture", severity: "critical" }
      ])
    };
  }
  async function close() {
    try {
      await leases.close();
    } finally {
      await client.close();
    }
  }
  return { runtime, close, inputs, client };
}
export async function proposalFixture(opts: Parameters<typeof writingFixture>[0] = {}) {
  const setup = await openProposals();
  try {
    let chapter: ChapterService | undefined;
    const f = await writingFixture({
      ...opts,
      extra(tx, service) {
        chapter = service;
        return opts.extra?.(tx, service) ?? {};
      }
    });
    const runtime = (options?: ProposalOptions) => {
      if (!chapter) throw new Error("章节端口缺失");
      return setup.runtime(f.tx, chapter, options);
    };
    return {
      ...f,
      runtime,
      calls: setup.inputs,
      client: setup.client,
      run: (job: WritingJob, options?: ProposalOptions) => executeWriting(runtime(options), job),
      close: async () => {
        try {
          await setup.close();
        } finally {
          await f.close();
        }
      }
    };
  } catch (error) {
    await setup.close();
    throw error;
  }
}

export async function queuedBook(
  f: AuthorFixture,
  prepare?: (b: Awaited<ReturnType<typeof writingBook>>) => Promise<unknown>
) {
  const book = await writingBook(f);
  const sent = await book.send(prepare ? await prepare(book) : book.input());
  const [task] = await book.tasks();
  if (sent.status !== 200 || !task) throw new Error("样书委托失败");
  const { tenantId, userId } = book.w;
  const job: WritingJob = { tenantId, userId, writerTaskId: task.writer_task_id };
  const attempts = () =>
    f.appSql.begin(async (tx) => {
      await tx`select set_config('app.tenant_id',${tenantId},true),set_config('app.user_id',${userId},true)`;
      return tx<
        {
          call_id: string;
          attempt_no: number;
          generation: number;
          writer_task_id: string;
          provider: string;
          usage_id: string | null;
          unexecuted_receipt: string | null;
          period: string;
          price: number;
          finish_reason: string | null;
        }[]
      >`select call_id,attempt_no,generation,writer_task_id,provider,usage_id,unexecuted_receipt,period_month::text as period,reserved_microunits::int as price,finish_reason from writing_attempts where writer_task_id=${job.writerTaskId} order by attempt_no`;
    });
  const events = () =>
    f.tx(job, (tx) =>
      tx.eventStore.list({ entityRef: { kind: "agent_task", id: job.writerTaskId }, limit: 20 })
    );
  const usage = () => f.tx(job, (tx) => tx.usage.listTaskUsage(job.writerTaskId, book.chapter));
  const state = () => f.tx(job, (tx) => tx.writingAttempts.find(job));
  return { ...book, job, id: task.id, attempts, events, usage, state };
}
