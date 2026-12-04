/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：在真实 PostgreSQL 验证自动审核系统扫描、微秒游标与唯一结算。
 */

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import {
  buildSystemDb,
  buildTenantDb,
  autoReviewWorkItemToDispatch,
  createDbClient,
  createPgTransactions,
  loadDbPoolConfigFromEnv,
  resolveAutoReviewRequest
} from "@narrative-maestro/core";
import type { DbClient, WithSystemTransaction, WithTenantTransaction } from "@narrative-maestro/core";
import type { AutoReviewScanPage } from "@narrative-maestro/core";
import { createUuidV7 } from "@narrative-maestro/shared";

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
    await client.system`insert into event_store (
      event_id, tenant_id, project_id, stream_id, stream_revision, kind, kind_version,
      actor_type, entity_ref, payload, cause_event_id
    ) values (
      ${createUuidV7()}, ${tenantId}, ${projectId}, ${`bad-settlement:${unsettled}`}, 1,
      'review.report_created', 1, 'system', '{}'::jsonb, '{}'::jsonb, ${unsettled}
    )`;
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
  });
});
