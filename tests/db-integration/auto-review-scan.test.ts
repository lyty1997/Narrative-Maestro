/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：在真实 PostgreSQL 验证自动审核系统扫描、微秒游标与唯一结算。
 */

import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import postgres from "postgres";

import {
  buildSystemDb,
  buildTenantDb,
  autoReviewWorkItemToDispatch,
  createAutoReviewSettlementPool,
  createDbClient,
  createPgTransactions,
  loadDbPoolConfigFromEnv,
  resolveAutoReviewRequest
} from "@narrative-maestro/core";
import type { DbClient, WithSystemTransaction, WithTenantTransaction } from "@narrative-maestro/core";
import type { AutoReviewScanPage } from "@narrative-maestro/core";
import { createUuidV7 } from "@narrative-maestro/shared";
import { backfillAutoReviewWorkset } from "../../packages/core/migrations/auto-review-workset-backfill.ts";

let client: DbClient;
let withSystemTransaction: WithSystemTransaction;
let withTenantTransaction: WithTenantTransaction;

beforeAll(async () => {
  client = await createDbClient(loadDbPoolConfigFromEnv(process.env));
  const tx = createPgTransactions({ client, buildTenantDb, buildSystemDb });
  withSystemTransaction = tx.withSystemTransaction;
  withTenantTransaction = tx.withTenantTransaction;
});

afterAll(async () => {
  await client.close();
});

describe("自动审核 system-only workset", () => {
  it("同毫秒内按微秒稳定分页，排除成功或最终失败且不暴露正文", async () => {
    const userId = createUuidV7();
    const tenantId = createUuidV7();
    const projectId = createUuidV7();
    const chapterId = createUuidV7();
    const ruleId = createUuidV7();
    const volumeId = createUuidV7();
    await client.system`insert into users (id, email) values (${userId}, ${`${userId}@scan.test`})`;
    await client.system`insert into tenants (id, name, owner_user_id) values (${tenantId}, 'scan', ${userId})`;
    await client.system`insert into tenant_members (tenant_id, user_id, role) values (${tenantId}, ${userId}, 'owner')`;
    await client.system`
      insert into projects (id, tenant_id, title, template_id, git_repo_path)
      values (${projectId}, ${tenantId}, ${projectId}, 'xuanhuan', ${`scan/${projectId}`})
    `;
    await client.system`
      insert into volumes (id, tenant_id, project_id, volume_number, title, chapter_range)
      values (${volumeId}, ${tenantId}, ${projectId}, 1, '卷', '[1,100001)'::int4range)
    `;
    await client.system`
      insert into rules (id, tenant_id, project_id, volume_id, chapter_number, detailed_outline)
      values (${ruleId}, ${tenantId}, ${projectId}, ${volumeId}, 1, '冻结细纲')
    `;
    await client.system`
      insert into chapters (id, tenant_id, project_id, volume_id, chapter_number, title, status, revision, git_ref)
      values (${chapterId}, ${tenantId}, ${projectId}, ${volumeId}, 1, '章节', 'REVIEWING', 3, 'abcdef123')
    `;

    const ids = Array.from({ length: 5 }, () => createUuidV7());
    // 固定同一毫秒内的微秒差；不同测试运行使用独立历史时间窗口，避免共享数据库夹具互相占页。
    const baseMs = Date.UTC(1950, 0, 1) + Math.floor(Math.random() * 2_000_000_000);
    const stamp = (microsecond: number): string =>
      `${new Date(baseMs).toISOString().slice(0, -1)}${String(microsecond).padStart(3, "0")}Z`;
    const payload = {
      chapter_id: chapterId,
      chapter_revision: 3,
      git_ref: "abcdef123",
      round: "textual",
      source: "writer_generated",
      requested_by_user_id: userId,
      review_basis: {
        v: 1,
        rule_id: ruleId,
        rule_revision: 2,
        detailed_outline: "冻结细纲",
        writing_constraints: {},
        hook_design: {},
        author_intent_ids: []
      }
    };
    for (const [index, id] of ids.entries()) {
      const timestamp = stamp((index + 1) * 10);
      const causeId = createUuidV7();
      const causePayload = {
        git_ref: "abcdef123",
        task_id: createUuidV7(),
        rule_id: ruleId,
        rule_revision: 2,
        base_git_ref: null,
        content_hash: "0".repeat(64),
        change_size: 1
      };
      await client.system`
        insert into event_store (
          event_id, tenant_id, project_id, stream_id, stream_revision, kind, kind_version,
          actor_type, actor_id, entity_ref, payload, git_ref, created_at
        ) values (
          ${causeId}, ${tenantId}, ${projectId}, ${`chapter:${chapterId}`}, ${index * 2 + 1},
          'chapter.generated', 1, 'writer', ${userId}, ${JSON.stringify({ kind: "chapter", id: chapterId })}::jsonb,
          ${JSON.stringify(causePayload)}::jsonb, 'abcdef123', ${timestamp}::timestamptz
        )
      `;
      await client.system`
        insert into event_store (
          event_id, tenant_id, project_id, stream_id, stream_revision, kind, kind_version,
          actor_type, actor_id, entity_ref, payload, cause_event_id, git_ref, created_at
        ) values (
          ${id}, ${tenantId}, ${projectId}, ${`chapter:${chapterId}`}, ${index * 2 + 2}, 'review.auto_requested', 1,
          'system', null, ${JSON.stringify({ kind: "chapter", id: chapterId })}::jsonb,
          ${JSON.stringify(payload)}::jsonb, ${causeId}, 'abcdef123', ${timestamp}::timestamptz
        )
      `;
    }
    const success = ids[1];
    const failure = ids[3];
    if (success === undefined || failure === undefined) throw new Error("缺少 request fixture");
    for (const [index, cause] of [success, failure].entries()) {
      const kind = index === 0 ? "review.report_created" : "review.auto_failed";
      const settledPayload =
        index === 0
          ? {
              auto_review_request_id: cause,
              task_id: createUuidV7(),
              report_id: createUuidV7(),
              chapter_id: chapterId,
              reviewed_chapter_revision: 3,
              reviewed_git_ref: "abcdef123",
              reviewed_rule_id: ruleId,
              reviewed_rule_revision: 2,
              reviewed_author_intent_ids: [],
              round: "textual",
              textual_issue_count: 0,
              structural_issue_count: 0,
              blocking_issue_count: 0,
              conclusion: "pass"
            }
          : {
              auto_review_request_id: cause,
              task_id: createUuidV7(),
              chapter_id: chapterId,
              error_code: "system.unknown",
              params: {}
            };
      await client.system`
        insert into event_store (
          event_id, tenant_id, project_id, stream_id, stream_revision, kind, kind_version,
          actor_type, actor_id, entity_ref, payload, cause_event_id, git_ref
        ) values (
          ${createUuidV7()}, ${tenantId}, ${projectId}, ${`chapter:${chapterId}`}, ${11 + index}, ${kind},
          ${index === 0 ? 3 : 1}, 'reviewer', ${userId},
          ${JSON.stringify({ kind: "chapter", id: chapterId })}::jsonb,
          ${JSON.stringify(settledPayload)}::jsonb, ${cause}, 'abcdef123'
        )
      `;
    }

    // 另一租户的损坏事实放在合法请求前、中、后，不能把内容带入返回值或阻断本租户。
    const badUser = createUuidV7();
    const badTenant = createUuidV7();
    const badProject = createUuidV7();
    await client.system`insert into users (id, email) values (${badUser}, ${`${badUser}@bad-scan.test`})`;
    await client.system`insert into tenants (id, name, owner_user_id) values (${badTenant}, 'bad-scan', ${badUser})`;
    await client.system`insert into tenant_members (tenant_id, user_id, role) values (${badTenant}, ${badUser}, 'owner')`;
    await client.system`insert into projects (id, tenant_id, title, template_id, git_repo_path)
      values (${badProject}, ${badTenant}, ${badProject}, 'xuanhuan', ${`bad-scan/${badProject}`})`;
    const badIds = [createUuidV7(), createUuidV7(), createUuidV7()];
    for (const [index, id] of badIds.entries()) {
      const microsecond = [0, 15, 60][index];
      if (microsecond === undefined) throw new Error("缺少损坏事件时间");
      await client.system`insert into event_store (
        event_id, tenant_id, project_id, stream_id, stream_revision, kind, kind_version,
        actor_type, entity_ref, payload, created_at
      ) values (
        ${id}, ${badTenant}, ${badProject}, ${`bad:${id}`}, 1, 'review.auto_requested', 1,
        'system', '{}'::jsonb, '{"unexpected":"sensitive"}'::jsonb, ${stamp(microsecond)}::timestamptz
      )`;
    }
    let isolatedCursor: string = Buffer.from(
      JSON.stringify({
        v: 1,
        created_at: new Date(baseMs - 1).toISOString(),
        event_id: createUuidV7()
      })
    ).toString("base64url");
    const isolated: string[] = [];
    for (let index = 0; index < 8; index += 1) {
      const cursorForPage: string = isolatedCursor;
      const page: AutoReviewScanPage = await withSystemTransaction((system) =>
        system.autoReviewScan.listUnsettledAutoReviewRequests({ limit: 1, cursor: cursorForPage })
      );
      expect(page.items.length + page.invalid.length).toBe(index === 3 || index === 5 ? 0 : 1);
      if (index === 1) {
        // 下一条恰是损坏 lookahead；当前合法页仍正常返回、不提前报告。
        expect(page.invalid).toEqual([]);
        expect(page.items[0]?.requestId).toBe(ids[0]);
      }
      isolated.push(page.items[0]?.requestId ?? page.invalid[0]?.requestId ?? "settled");
      for (const item of page.invalid) {
        expect(item).toEqual({ requestId: item.requestId, tenantId: badTenant, reason: "invalid_request" });
        expect(JSON.stringify(item)).not.toContain("sensitive");
      }
      if (page.nextCursor === null && index < 7) throw new Error("扫描意外提前结束");
      if (page.nextCursor !== null) isolatedCursor = page.nextCursor;
    }
    expect(isolated).toEqual([badIds[0], ids[0], badIds[1], "settled", ids[2], "settled", ids[4], badIds[2]]);

    const directed = await withSystemTransaction((system) =>
      system.autoReviewScan.findUnsettledAutoReviewRequest(ids[0] ?? "")
    );
    expect(directed).toMatchObject({ kind: "item", item: { requestId: ids[0], tenantId } });
    expect(
      await withSystemTransaction((system) => system.autoReviewScan.findUnsettledAutoReviewRequest(success))
    ).toBeNull();
    expect(
      await withSystemTransaction((system) => system.autoReviewScan.findUnsettledAutoReviewRequest("invalid"))
    ).toBeNull();
    expect(
      await withSystemTransaction((system) =>
        system.autoReviewScan.findUnsettledAutoReviewRequest(badIds[0] ?? "")
      )
    ).toMatchObject({
      kind: "invalid",
      item: { requestId: badIds[0], tenantId: badTenant, reason: "invalid_request" }
    });

    const found: string[] = [];
    let cursor: string | undefined;
    do {
      const page = await withSystemTransaction((system) =>
        system.autoReviewScan.listUnsettledAutoReviewRequests({
          limit: 1,
          ...(cursor === undefined ? {} : { cursor })
        })
      );
      for (const item of page.items) {
        if (item.tenantId !== tenantId) continue;
        found.push(item.requestId);
        expect(Object.keys(item).sort()).toEqual([
          "chapterId",
          "payload",
          "projectId",
          "requestId",
          "tenantId",
          "userId"
        ]);
        expect(item).toMatchObject({ projectId, chapterId, userId, payload });
        expect(JSON.stringify(item)).not.toContain("prompt");
        const dispatch = autoReviewWorkItemToDispatch(item);
        expect(dispatch.tenantContext).toEqual({ tenantId, userId });
        expect(dispatch.commandContext.idempotencyKey).toBe(`chapter.review:${item.requestId}`);
        const resolved = await withTenantTransaction(dispatch.tenantContext, (db) =>
          resolveAutoReviewRequest(dispatch.tenantContext, db, {
            requestId: dispatch.command.autoReviewRequestId,
            chapterId: dispatch.command.chapterId,
            chapterRevision: dispatch.command.chapterRevision,
            gitRef: dispatch.command.gitRef,
            round: dispatch.command.round,
            idempotencyKey: dispatch.commandContext.idempotencyKey
          })
        );
        expect(resolved).toMatchObject({ requestId: item.requestId, projectId, chapterId, userId });
        expect(resolved.requestHash).toMatch(/^[0-9a-f]{64}$/u);
      }
      cursor = page.nextCursor ?? undefined;
    } while (cursor !== undefined);
    expect(found).toEqual([ids[0], ids[2], ids[4]]);
    expect(new Set(found).size).toBe(3);
    // 旧版本直接写入的合法终态由新进程按代次复核，跨租户或过时代次都不能移除候选。
    for (const requestId of [success, failure]) {
      const [candidate] = await client.system<{ generation: string }[]>`
        select generation from auto_review_scan_workset where request_id=${requestId}
      `;
      if (candidate === undefined) throw new Error("缺少旧版本终态候选");
      const settlementSource = createAutoReviewSettlementPool(loadDbPoolConfigFromEnv(process.env), {
        operationTimeoutMs: 1_000
      });
      try {
        expect(
          await settlementSource.reconcile({
            requestId,
            tenantId: badTenant,
            userId: badUser,
            generation: candidate.generation
          })
        ).toBe(false);
        expect(
          await settlementSource.reconcile({ requestId, tenantId, userId, generation: createUuidV7() })
        ).toBe(false);
        if (requestId === success) {
          let signalLocked!: () => void;
          let releaseLock!: () => void;
          const locked = new Promise<void>((resolve) => {
            signalLocked = resolve;
          });
          const release = new Promise<void>((resolve) => {
            releaseLock = resolve;
          });
          const holder = client.system.begin(async (tx) => {
            await tx`select request_id from auto_review_scan_workset where request_id=${requestId} for update`;
            signalLocked();
            await release;
            await tx`update auto_review_scan_workset set generation=gen_random_uuid() where request_id=${requestId}`;
          });
          await locked;
          const cleanup = withTenantTransaction({ tenantId, userId }, (db) =>
            db.eventStore.reconcileAutoReviewSettlement(requestId, candidate.generation)
          );
          try {
            let blocked = false;
            for (let attempt = 0; attempt < 100 && !blocked; attempt += 1) {
              const [row] = await client.system<{ blocked: boolean }[]>`
              select exists(select 1 from pg_locks where not granted) as blocked
            `;
              blocked = row?.blocked === true;
              if (!blocked) await new Promise((resolve) => setTimeout(resolve, 20));
            }
            expect(blocked).toBe(true);
          } finally {
            releaseLock();
          }
          await holder;
          expect(await cleanup).toBe(false);
          const [changed] = await client.system<{ generation: string }[]>`
          select generation from auto_review_scan_workset where request_id=${requestId}
        `;
          if (changed === undefined) throw new Error("并发标记被错误移除");
          candidate.generation = changed.generation;
        }
        if (requestId === failure) {
          let signalLocked!: (pid: number) => void;
          let releaseLock!: () => void;
          const locked = new Promise<number>((resolve) => {
            signalLocked = resolve;
          });
          const release = new Promise<void>((resolve) => {
            releaseLock = resolve;
          });
          const observer = postgres(process.env["DATABASE_URL"] ?? "", { max: 1 });
          const holder = client.system.begin(async (tx) => {
            const [backend] = await tx<{ pid: number }[]>`select pg_backend_pid() as pid`;
            if (backend === undefined) throw new Error("缺少持锁事务身份");
            await tx`select request_id from auto_review_scan_workset where request_id=${requestId} for update`;
            signalLocked(backend.pid);
            await release;
          });
          const holderPid = await locked;
          const cleanup = settlementSource
            .reconcile({ requestId, tenantId, userId, generation: candidate.generation })
            .then(
              () => null,
              (error: unknown) => error
            );
          try {
            await vi.waitFor(
              async () => {
                const [row] = await observer<{ blocked: boolean }[]>`
                select exists(select 1 from pg_stat_activity
                  where application_name='nm-auto-review-settlement'
                    and ${holderPid} = any(pg_blocking_pids(pid))) as blocked
              `;
                expect(row?.blocked).toBe(true);
              },
              { timeout: 800, interval: 20 }
            );
            expect(await cleanup).toMatchObject({ reason: "deadline" });
          } finally {
            releaseLock();
            await holder;
            await cleanup;
            await observer.end();
          }
          const [remaining] = await client.system<{ generation: string }[]>`
          select generation from auto_review_scan_workset where request_id=${requestId}
        `;
          expect(remaining?.generation).toBe(candidate.generation);
        }
        expect(
          await settlementSource.reconcile({ requestId, tenantId, userId, generation: candidate.generation })
        ).toBe(true);
      } finally {
        await settlementSource.close();
      }
    }
    // 大量已结算历史存在于 EventStore 时，单项分页应直接到达后续待处理请求。
    const scaleStart = new Date(Date.UTC(1900, 0, 1) + Math.floor(Math.random() * 2_000_000_000));
    const scalePending = new Date(scaleStart.getTime() + 1000);
    const history = await client.system<{ event_id: string }[]>`
      insert into event_store (event_id, tenant_id, project_id, stream_id, stream_revision, kind,
        kind_version, actor_type, actor_id, entity_ref, payload, cause_event_id, git_ref, created_at)
      select gen_random_uuid(), tenant_id, project_id, stream_id, 1000 + n, kind,
        kind_version, actor_type, actor_id, entity_ref, payload, cause_event_id, git_ref,
        ${scaleStart.toISOString()}::timestamptz + n * interval '1 microsecond'
      from event_store cross join generate_series(1, 128) n where event_id=${success}
      returning event_id
    `;
    const historicalIds = history.map((row) => row.event_id);
    await client.system`
      insert into event_store (event_id, tenant_id, project_id, stream_id, stream_revision, kind,
        kind_version, actor_type, actor_id, entity_ref, payload, cause_event_id, git_ref, created_at)
      select gen_random_uuid(), request.tenant_id, request.project_id, request.stream_id,
        request.stream_revision + 1000, settlement.kind, settlement.kind_version,
        settlement.actor_type, settlement.actor_id, settlement.entity_ref,
        jsonb_set(settlement.payload, '{auto_review_request_id}', to_jsonb(request.event_id::text)),
        request.event_id, settlement.git_ref, request.created_at
      from event_store request cross join event_store settlement
      where request.event_id = any(${client.system.array(historicalIds)}::uuid[])
        and settlement.cause_event_id=${success} and settlement.kind='review.report_created'
    `;
    const historicalCandidates = await client.system<{ request_id: string; generation: string }[]>`
      select request_id, generation from auto_review_scan_workset
      where request_id = any(${client.system.array(historicalIds)}::uuid[])
    `;
    expect(historicalCandidates).toHaveLength(128);
    await withTenantTransaction({ tenantId, userId }, async (db) => {
      for (const candidate of historicalCandidates)
        expect(
          await db.eventStore.reconcileAutoReviewSettlement(candidate.request_id, candidate.generation)
        ).toBe(true);
    });
    const [pending] = await client.system<{ event_id: string }[]>`
      insert into event_store (event_id, tenant_id, project_id, stream_id, stream_revision, kind,
        kind_version, actor_type, actor_id, entity_ref, payload, cause_event_id, git_ref, created_at)
      select gen_random_uuid(), tenant_id, project_id, stream_id, 4000, kind,
        kind_version, actor_type, actor_id, entity_ref, payload, cause_event_id, git_ref, ${scalePending.toISOString()}::timestamptz
      from event_store where event_id=${success} returning event_id
    `;
    if (pending === undefined) throw new Error("缺少待处理请求");
    const scalePage = await withSystemTransaction((system) =>
      system.autoReviewScan.listUnsettledAutoReviewRequests({
        limit: 1,
        cursor: Buffer.from(
          JSON.stringify({
            v: 1,
            created_at: new Date(scaleStart.getTime() - 1).toISOString(),
            event_id: createUuidV7()
          })
        ).toString("base64url")
      })
    );
    expect(scalePage.items.map((item) => item.requestId)).toEqual([pending.event_id]);
    expect(scalePage.settled).toEqual([]);
    await withTenantTransaction({ tenantId, userId }, (db) => {
      expect(Object.hasOwn(db, "autoReviewScan")).toBe(false);
      return Promise.resolve();
    });
    await expect(client.system`
      insert into event_store (
        event_id, tenant_id, project_id, stream_id, stream_revision, kind,
        actor_type, entity_ref, payload, cause_event_id
      ) values (
        ${createUuidV7()}, ${tenantId}, ${projectId}, ${`duplicate:${success}`}, 1, 'review.auto_failed',
        'system', ${JSON.stringify({ kind: "chapter", id: chapterId })}::jsonb, '{}'::jsonb, ${success}
      )
    `).rejects.toThrow();

    // 不可信的同 cause 结算不能把请求伪装成已完成；必须报告损坏并让其它请求继续可见。
    const unsettled = ids[0];
    if (unsettled === undefined) throw new Error("缺少未结算请求");
    const [beforeInvalid] = await client.system<{ generation: string }[]>`
      select generation from auto_review_scan_workset where request_id=${unsettled}
    `;
    if (beforeInvalid === undefined) throw new Error("缺少未结算候选");
    await client.system`insert into event_store (
      event_id, tenant_id, project_id, stream_id, stream_revision, kind, kind_version,
      actor_type, entity_ref, payload, cause_event_id
    ) values (
      ${createUuidV7()}, ${tenantId}, ${projectId}, ${`bad-settlement:${unsettled}`}, 1,
      'review.report_created', 1, 'system', '{}'::jsonb, '{}'::jsonb, ${unsettled}
    )`;
    const [afterInvalid] = await client.system<{ generation: string }[]>`
      select generation from auto_review_scan_workset where request_id=${unsettled}
    `;
    expect(afterInvalid?.generation).not.toBe(beforeInvalid.generation);
    expect(
      await withTenantTransaction({ tenantId, userId }, (db) =>
        db.eventStore.reconcileAutoReviewSettlement(unsettled, beforeInvalid.generation)
      )
    ).toBe(false);
    const unaffected = ids[2];
    if (unaffected === undefined) throw new Error("缺少其他未结算请求");
    await client.system`insert into event_store (
      event_id, tenant_id, project_id, stream_id, stream_revision, kind, kind_version,
      actor_type, entity_ref, payload, cause_event_id
    ) values (
      ${createUuidV7()}, ${badTenant}, ${badProject}, ${`foreign-settlement:${unaffected}`}, 1,
      'review.auto_failed', 1, 'system', '{}'::jsonb, '{}'::jsonb, ${unaffected}
    )`;
    let resume: string | null = Buffer.from(
      JSON.stringify({
        v: 1,
        created_at: new Date(baseMs - 1).toISOString(),
        event_id: createUuidV7()
      })
    ).toString("base64url");
    const reported: string[] = [];
    const reasons = new Map<string, string>();
    const surviving: string[] = [];
    for (let index = 0; index < 8 && resume !== null; index += 1) {
      const pageCursor: string = resume;
      const page: AutoReviewScanPage = await withSystemTransaction((system) =>
        system.autoReviewScan.listUnsettledAutoReviewRequests({ limit: 1, cursor: pageCursor })
      );
      reported.push(...page.invalid.map((item) => item.requestId));
      for (const item of page.invalid) reasons.set(item.requestId, item.reason);
      surviving.push(...page.items.map((item) => item.requestId));
      resume = page.nextCursor;
    }
    expect(reported).toContain(unsettled);
    expect(reasons.get(unsettled)).toBe("invalid_settlement");
    expect(surviving).toContain(unaffected);
    expect(reported).not.toContain(unaffected);
    expect(
      await withSystemTransaction((system) => system.autoReviewScan.findUnsettledAutoReviewRequest(unsettled))
    ).toMatchObject({
      kind: "invalid",
      item: { requestId: unsettled, reason: "invalid_settlement" }
    });
    expect(
      await withSystemTransaction((system) =>
        system.autoReviewScan.findUnsettledAutoReviewRequest(unaffected)
      )
    ).toMatchObject({
      kind: "item",
      item: { requestId: unaffected, tenantId }
    });
    const invalidCauses: string[] = [];
    for (const [index, defect] of ["wrong_chapter", "broken_payload"].entries()) {
      const causeId = createUuidV7();
      const requestId = createUuidV7();
      invalidCauses.push(requestId);
      const causeChapter = defect === "wrong_chapter" ? createUuidV7() : chapterId;
      const rev = 20 + index * 3;
      const chapterEntity = JSON.stringify({ kind: "chapter", id: chapterId });
      await client.system`insert into event_store (event_id, tenant_id, project_id, stream_id, stream_revision,
        kind, kind_version, actor_type, actor_id, entity_ref, payload, git_ref)
        select ${causeId}, tenant_id, project_id, ${"chapter:" + causeChapter}, ${rev}, kind, kind_version,
          actor_type, actor_id, ${JSON.stringify({ kind: "chapter", id: causeChapter })}::jsonb,
          case when ${defect === "broken_payload"} then '{}'::jsonb else payload end, git_ref
        from event_store where event_id=(select cause_event_id from event_store where event_id=${success})`;
      await client.system`insert into event_store (event_id, tenant_id, project_id, stream_id, stream_revision,
        kind, kind_version, actor_type, entity_ref, payload, cause_event_id, git_ref, created_at)
        values (${requestId},${tenantId},${projectId},${"chapter:" + chapterId},${rev + 1},'review.auto_requested',1,
          'system',${chapterEntity}::jsonb,${JSON.stringify(payload)}::jsonb,${causeId},'abcdef123',${stamp(80 + index)}::timestamptz)`;
      await client.system`insert into event_store (event_id, tenant_id, project_id, stream_id, stream_revision,
        kind, kind_version, actor_type, actor_id, entity_ref, payload, cause_event_id, git_ref)
        select ${createUuidV7()},tenant_id,project_id,stream_id,${rev + 2},kind,kind_version,actor_type,actor_id,
          entity_ref,payload || jsonb_build_object('auto_review_request_id', ${requestId}::uuid),${requestId},git_ref
        from event_store where cause_event_id=${success} and kind='review.report_created'`;
      await expect(
        withTenantTransaction({ tenantId, userId }, (db) =>
          resolveAutoReviewRequest({ tenantId, userId }, db, {
            requestId,
            chapterId,
            chapterRevision: 3,
            gitRef: "abcdef123",
            round: "textual",
            idempotencyKey: "chapter.review:" + requestId
          })
        )
      ).rejects.toMatchObject({ code: "review.auto_request_not_found" });
      expect
        .soft(
          await withSystemTransaction((db) => db.autoReviewScan.findUnsettledAutoReviewRequest(requestId))
        )
        .toEqual({ kind: "invalid", item: { requestId, tenantId, reason: "invalid_request" } });
    }
    await client.system`update projects set deleted_at=now() where id=${projectId}`;
    expect
      .soft(await withSystemTransaction((db) => db.autoReviewScan.findUnsettledAutoReviewRequest(unaffected)))
      .toBeNull();
    const archived = await withSystemTransaction((db) =>
      db.autoReviewScan.listUnsettledAutoReviewRequests({
        limit: 1,
        cursor: Buffer.from(JSON.stringify({ v: 1, created_at: stamp(29), event_id: unaffected })).toString(
          "base64url"
        )
      })
    );
    expect(archived).toMatchObject({ items: [], invalid: [] });
    expect(typeof archived.nextCursor).toBe("string");
    expect(await client.system`select event_id from event_store where event_id=${unaffected}`).toHaveLength(
      1
    );

    // 用空的临时工作集运行真实迁移回填，检验历史终态、未结算和损坏事实的分类。
    await client.system.begin(async (tx) => {
      await tx`create temporary table auto_review_scan_workset (
        request_id uuid primary key, tenant_id uuid not null, created_at timestamptz not null,
        generation uuid not null default gen_random_uuid()
      ) on commit drop`;
      await backfillAutoReviewWorkset(tx);
      const rows = await tx<{ request_id: string }[]>`
        select request_id from auto_review_scan_workset
        where request_id = any(${tx.array([success, failure, unsettled, unaffected, ...invalidCauses, ...historicalIds])}::uuid[])
      `;
      const restored = new Set(rows.map((row) => row.request_id));
      expect(restored.has(success)).toBe(false);
      expect(restored.has(failure)).toBe(false);
      expect(restored.has(unsettled)).toBe(true);
      expect(restored.has(unaffected)).toBe(true);
      for (const id of invalidCauses) expect(restored.has(id)).toBe(true);
      for (const id of historicalIds) expect(restored.has(id)).toBe(false);
    });
  });
});
