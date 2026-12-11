/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：用真实 PostgreSQL 临时表验证历史审核标记回填、隔离与防伪造。
 */
import { readFileSync } from "node:fs";

import postgres from "postgres";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { createUuidV7 } from "@narrative-maestro/shared";

import { checkReviewUpgrade } from "../../packages/core/migrations/review-upgrade-preflight.ts";
import { mapTestMigration, roles } from "./test-roles.ts";

const migration = mapTestMigration(
  readFileSync("packages/core/migrations/0019_legacy_review_unresolved.sql", "utf8")
);
let admin: postgres.Sql;

beforeAll(() => {
  const url = process.env["DATABASE_URL"];
  if (!url) throw new Error("测试需要隔离数据库的管理连接");
  admin = postgres(url, { max: 1, onnotice: () => undefined });
});

afterAll(async () => {
  await admin.end();
});

async function withLegacyFixture(
  run: (
    tx: postgres.TransactionSql,
    ids: Readonly<{
      tenantA: string;
      tenantB: string;
      projectA: string;
      projectB: string;
      archivedProject: string;
      chapterA: string;
      chapterB: string;
      archivedChapter: string;
      otherChapter: string;
    }>
  ) => Promise<void>
): Promise<void> {
  const ids = {
    tenantA: createUuidV7(),
    tenantB: createUuidV7(),
    projectA: createUuidV7(),
    projectB: createUuidV7(),
    archivedProject: createUuidV7(),
    chapterA: createUuidV7(),
    chapterB: createUuidV7(),
    archivedChapter: createUuidV7(),
    otherChapter: createUuidV7()
  };
  const rollback = new Error("test rollback");
  try {
    await admin.begin(async (tx) => {
      // 搜索路径只指向当前连接的临时表；真实业务表与测试夹具的 DDL 均在回滚事务之外不可见。
      await tx`CREATE TEMP TABLE projects (id uuid PRIMARY KEY, tenant_id uuid, deleted_at timestamptz) ON COMMIT DROP`;
      await tx`SET LOCAL search_path = pg_temp, public`;
      await tx`CREATE TEMP TABLE chapters (
        id uuid PRIMARY KEY, tenant_id uuid NOT NULL, project_id uuid NOT NULL, status text,
        deleted_at timestamptz, revision integer, git_ref text, UNIQUE (tenant_id, project_id, id)
      ) ON COMMIT DROP`;
      await tx`CREATE TEMP TABLE rules (id uuid, hook_design jsonb) ON COMMIT DROP`;
      await tx`CREATE TEMP TABLE tenant_members (tenant_id uuid, user_id uuid) ON COMMIT DROP`;
      await tx`CREATE TEMP TABLE idempotency_keys (
        tenant_id uuid, user_id uuid, operation_type text, idempotency_key text, status text,
        request_hash text, operation_context jsonb, response_status integer, response_body jsonb, error_code text
      ) ON COMMIT DROP`;
      await tx`CREATE TEMP TABLE event_store (
        event_id uuid, tenant_id uuid, project_id uuid, stream_id text, stream_revision integer,
        kind text, kind_version integer, actor_type text, actor_id uuid, entity_ref jsonb,
        payload jsonb, cause_event_id uuid, git_ref text
      ) ON COMMIT DROP`;
      await tx`INSERT INTO projects VALUES
        (${ids.projectA}, ${ids.tenantA}, NULL),
        (${ids.projectB}, ${ids.tenantB}, NULL),
        (${ids.archivedProject}, ${ids.tenantA}, now())`;
      await tx`INSERT INTO chapters VALUES
        (${ids.chapterA}, ${ids.tenantA}, ${ids.projectA}, 'REVIEWING', NULL, 3, NULL),
        (${ids.chapterB}, ${ids.tenantB}, ${ids.projectB}, 'REVIEWING', NULL, 7, 'abcdef123'),
        (${ids.archivedChapter}, ${ids.tenantA}, ${ids.archivedProject}, 'REVIEWING', NULL, 2, NULL),
        (${ids.otherChapter}, ${ids.tenantA}, ${ids.projectA}, 'BACKLOG', NULL, 1, NULL)`;
      await tx`INSERT INTO rules VALUES (${createUuidV7()}, '{}'::jsonb)`;
      await run(tx, ids);
      throw rollback;
    });
  } catch (error) {
    if (error !== rollback) throw error;
  }
}

describe("0019 旧版在审升级", () => {
  it("同租户混合旧章节与其他章节的历史请求时，回填不逐章扫描请求", async () => {
    await withLegacyFixture(async (tx, ids) => {
      await tx`INSERT INTO chapters SELECT gen_random_uuid(), ${ids.tenantA}, ${ids.projectA},
        'REVIEWING', NULL, 1, NULL FROM generate_series(1,1547)`;
      await tx`WITH other_chapters AS (
          INSERT INTO chapters SELECT gen_random_uuid(), ${ids.tenantA}, ${ids.projectA},
            'USER_REVIEW', NULL, 2, 'abcdef123' FROM generate_series(1,2000) RETURNING id
        )
        INSERT INTO event_store (event_id, tenant_id, project_id, stream_id, stream_revision, kind, entity_ref, payload)
        SELECT gen_random_uuid(), ${ids.tenantA}, ${ids.projectA}, 'chapter:' || id, 1, 'review.auto_requested',
          jsonb_build_object('id',id), jsonb_build_object('chapter_id',id)
        FROM other_chapters`;
      await tx`ANALYZE chapters`;
      await tx`ANALYZE event_store`;
      await checkReviewUpgrade(tx);
      const start = migration.indexOf("INSERT INTO legacy_review_unresolved");
      expect(start).toBeGreaterThan(0);
      await tx.unsafe(migration.slice(0, start)).simple();
      interface Plan {
        "Actual Rows": number;
        "Actual Loops": number;
        "Rows Removed by Filter"?: number;
        "Rows Removed by Join Filter"?: number;
        Plans?: Plan[];
      }
      const [row] = await tx.unsafe<{ "QUERY PLAN": { Plan: Plan }[] }[]>(
        `EXPLAIN (ANALYZE, TIMING OFF, FORMAT JSON) ${migration.slice(start)}`
      );
      function maxRowsVisited(plan: Plan): number {
        const rows =
          plan["Actual Rows"] +
          (plan["Rows Removed by Filter"] ?? 0) +
          (plan["Rows Removed by Join Filter"] ?? 0);
        return Math.max(rows * plan["Actual Loops"], ...(plan.Plans ?? []).map(maxRowsVisited));
      }
      // 允许顺序扫描、排序或哈希。逐章遍历会超过三百万次。
      const plan = row?.["QUERY PLAN"][0]?.Plan;
      if (!plan) throw new Error("缺少 0019 回填执行计划");
      expect(maxRowsVisited(plan)).toBeLessThan(50_000);
      expect(await tx`SELECT count(*)::int AS n FROM legacy_review_unresolved`).toEqual([{ n: 1549 }]);
    });
  });

  it("持锁预检后只标记活动旧章节，保留原记录并强制只读租户隔离", async () => {
    await withLegacyFixture(async (tx, ids) => {
      const before = await tx`SELECT * FROM chapters ORDER BY id`;
      await checkReviewUpgrade(tx);
      await tx.unsafe(migration).simple();
      const markers = await tx<{ chapter_id: string; chapter_revision: number; git_ref: string | null }[]>`
        SELECT chapter_id, chapter_revision, git_ref FROM legacy_review_unresolved ORDER BY chapter_id`;
      expect(markers).toHaveLength(2);
      expect(markers).toEqual(
        expect.arrayContaining([
          { chapter_id: ids.chapterA, chapter_revision: 3, git_ref: null },
          { chapter_id: ids.chapterB, chapter_revision: 7, git_ref: "abcdef123" }
        ])
      );
      expect(await tx`SELECT * FROM chapters ORDER BY id`).toEqual(before);
      expect(await tx`SELECT * FROM event_store`).toHaveLength(0);

      await expect(
        tx.savepoint(
          (sp) => sp`INSERT INTO legacy_review_unresolved
          (chapter_id, tenant_id, project_id, chapter_revision) VALUES
          (${ids.otherChapter}, ${ids.tenantA}, ${ids.projectB}, 1)`
        )
      ).rejects.toMatchObject({ code: "23503" });
      await expect(tx.savepoint((sp) => sp`DELETE FROM legacy_review_unresolved`)).rejects.toMatchObject({
        code: "P0001"
      });

      await tx`SET LOCAL ROLE ${tx(roles.app)}`;
      await tx`SELECT set_config('app.tenant_id', ${ids.tenantA}, true)`;
      expect(await tx`SELECT chapter_id FROM legacy_review_unresolved`).toEqual([
        { chapter_id: ids.chapterA }
      ]);
      await expect(tx.savepoint((sp) => sp`DELETE FROM legacy_review_unresolved`)).rejects.toMatchObject({
        code: "42501"
      });
      await tx`SET LOCAL ROLE ${tx(roles.system)}`;
      expect(await tx`SELECT chapter_id FROM legacy_review_unresolved`).toHaveLength(2);
      await expect(
        tx.savepoint(
          (sp) => sp`INSERT INTO legacy_review_unresolved
          (chapter_id, tenant_id, project_id, chapter_revision) VALUES
          (${ids.otherChapter}, ${ids.tenantA}, ${ids.projectA}, 1)`
        )
      ).rejects.toMatchObject({ code: "42501" });
    });
  });

  it("缺少预检或已有损坏请求时拒绝回填，不创建标记表", async () => {
    await withLegacyFixture(async (tx, ids) => {
      await expect(tx.savepoint((sp) => sp.unsafe(migration).simple())).rejects.toThrow(/preflight/);
      await tx`INSERT INTO event_store VALUES (
        ${createUuidV7()}, ${ids.tenantA}, ${ids.projectA}, ${`chapter:${ids.chapterA}`}, 1,
        'review.auto_requested', 1, 'system', NULL, '{}'::jsonb, '{}'::jsonb, NULL, NULL
      )`;
      await expect(checkReviewUpgrade(tx)).rejects.toThrow(`chapter=${ids.chapterA}`);
      const [row] = await tx<{ marker: string | null }[]>`
        SELECT to_regclass('pg_temp.legacy_review_unresolved')::text AS marker`;
      expect(row?.marker).toBeNull();
    });
  });

  it("大写章节流中的损坏请求不能被当成请求缺失", async () => {
    await withLegacyFixture(async (tx, ids) => {
      await tx`INSERT INTO event_store VALUES (
        ${createUuidV7()}, ${ids.tenantA}, ${ids.projectA}, ${`CHAPTER:${ids.chapterA.toUpperCase()}`}, 1,
        'review.auto_requested', 1, 'system', NULL, '{}'::jsonb, '{}'::jsonb, NULL, NULL
      )`;
      await expect(checkReviewUpgrade(tx)).rejects.toThrow(`chapter=${ids.chapterA}`);
    });
  });

  it.each(["both", "entity", "payload"] as const)(
    "流名损坏但可从 %s 归属的请求阻断预检与历史标记",
    async (hint) => {
      await withLegacyFixture(async (tx, ids) => {
        // 先给 SQL 单独的已预检快照，再插入反例，独立验证回填也能识别它。
        await checkReviewUpgrade(tx);
        const entity = {
          kind: "chapter",
          id: hint === "payload" ? ids.otherChapter : ids.chapterA.toUpperCase()
        };
        const payload = { chapter_id: hint === "entity" ? ids.otherChapter : ids.chapterA.toUpperCase() };
        await tx`INSERT INTO event_store VALUES (${createUuidV7()}, ${ids.tenantA}, ${ids.projectA},
        'incorrect-stream', 1, 'review.auto_requested', 1, 'system', NULL, ${tx.json(entity)},
        ${tx.json(payload)}, NULL, NULL)`;
        await tx.unsafe(migration).simple();
        expect
          .soft(await tx`SELECT chapter_id FROM legacy_review_unresolved ORDER BY chapter_id`)
          .toEqual([{ chapter_id: ids.chapterB }]);
        await expect(checkReviewUpgrade(tx)).rejects.toThrow(`chapter=${ids.chapterA}`);
      });
    }
  );

  it("流名无关时，其他租户或其他项目的载荷不能占用本章的历史标记", async () => {
    await withLegacyFixture(async (tx, ids) => {
      const entity = tx.json({ kind: "chapter", id: ids.chapterA });
      const payload = tx.json({ chapter_id: ids.chapterA });
      for (const [tenant, project] of [
        [ids.tenantB, ids.projectB],
        [ids.tenantA, ids.archivedProject]
      ] as const) {
        await tx`INSERT INTO event_store VALUES (${createUuidV7()}, ${tenant}, ${project}, 'other-stream', 1,
          'review.auto_requested', 1, 'system', NULL, ${entity}, ${payload}, NULL, NULL)`;
      }
      await checkReviewUpgrade(tx);
      await tx.unsafe(migration).simple();
      expect(
        await tx`SELECT chapter_id FROM legacy_review_unresolved WHERE chapter_id=${ids.chapterA}`
      ).toEqual([{ chapter_id: ids.chapterA }]);
    });
  });

  it.each([false, true])("大写章节流中的有效请求与不同物理流冲突=%s", async (conflict) => {
    await withLegacyFixture(async (tx, ids) => {
      const userId = createUuidV7();
      const ruleId = createUuidV7();
      const causeId = createUuidV7();
      const requestId = createUuidV7();
      const stream = `CHAPTER:${ids.chapterA.toUpperCase()}`;
      const entity = JSON.stringify({ kind: "chapter", id: ids.chapterA });
      const cause = JSON.stringify({
        chapter_id: ids.chapterA,
        git_ref: "abcdef123",
        source: "author_publish",
        idempotency_key: `chapter.publish:${createUuidV7()}`
      });
      const request = JSON.stringify({
        chapter_id: ids.chapterA,
        chapter_revision: 3,
        git_ref: "abcdef123",
        round: "textual",
        source: "author_publish",
        requested_by_user_id: userId,
        review_basis: {
          v: 1,
          rule_id: ruleId,
          rule_revision: 1,
          detailed_outline: "冻结细纲",
          writing_constraints: {},
          hook_design: {},
          author_intent_ids: []
        }
      });
      await tx`UPDATE chapters SET git_ref='abcdef123' WHERE id=${ids.chapterA}`;
      await tx`INSERT INTO tenant_members VALUES (${ids.tenantA}, ${userId})`;
      await tx`INSERT INTO event_store VALUES
        (${causeId}, ${ids.tenantA}, ${ids.projectA}, ${stream}, 1, 'chapter.review_resubmitted', 1,
          'user', ${userId}, ${entity}::text::jsonb, ${cause}::text::jsonb, NULL, 'abcdef123'),
        (${requestId}, ${ids.tenantA}, ${ids.projectA}, ${stream}, 2, 'review.auto_requested', 1,
          'system', NULL, ${entity}::text::jsonb, ${request}::text::jsonb, ${causeId}, 'abcdef123')`;
      if (conflict) {
        await tx`INSERT INTO event_store VALUES (
          ${createUuidV7()}, ${ids.tenantA}, ${ids.projectA}, ${`chapter:${ids.chapterA}`}, 1,
          'review.auto_requested', 1, 'system', NULL, '{}'::jsonb, '{}'::jsonb, NULL, NULL
        )`;
        await expect(checkReviewUpgrade(tx)).rejects.toThrow(`chapter=${ids.chapterA}`);
        return;
      }
      await checkReviewUpgrade(tx);
      await tx.unsafe(migration).simple();
      const markers = await tx<{ chapter_id: string }[]>`SELECT chapter_id FROM legacy_review_unresolved`;
      expect(markers).toEqual([{ chapter_id: ids.chapterB }]);
    });
  });

  it("预检等待并发 Rule 写入后读取已提交值，不能漏掉新损坏", async () => {
    const url = process.env["DATABASE_URL"];
    if (!url) throw new Error("测试需要隔离数据库的管理连接");
    const schemaName = `nm_legacy_${createUuidV7().replaceAll("-", "")}`;
    const ns = admin(schemaName);
    const ruleId = createUuidV7();
    const holder = postgres(url, { max: 1 });
    const migrator = postgres(url, { max: 1 });
    const observer = postgres(url, { max: 1 });
    let release = (): void => undefined;
    let signalLocked = (): void => undefined;
    const locked = new Promise<void>((resolve) => {
      signalLocked = resolve;
    });
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let holding: Promise<unknown> | undefined;
    let attempt: Promise<{ ok: true } | { ok: false; error: unknown }> | undefined;
    let schemaCreated = false;
    try {
      await admin`CREATE SCHEMA ${ns}`;
      schemaCreated = true;
      await admin`CREATE TABLE ${ns}.projects (id uuid, tenant_id uuid, deleted_at timestamptz)`;
      await admin`CREATE TABLE ${ns}.chapters (
        id uuid, tenant_id uuid, project_id uuid, status text, deleted_at timestamptz, revision integer, git_ref text
      )`;
      await admin`CREATE TABLE ${ns}.rules (id uuid, hook_design jsonb)`;
      await admin`CREATE TABLE ${ns}.tenant_members (tenant_id uuid, user_id uuid)`;
      await admin`CREATE TABLE ${ns}.idempotency_keys (
        tenant_id uuid, user_id uuid, operation_type text, idempotency_key text, status text,
        request_hash text, operation_context jsonb, response_status integer, response_body jsonb, error_code text
      )`;
      await admin`CREATE TABLE ${ns}.event_store (
        event_id uuid, tenant_id uuid, project_id uuid, stream_id text, stream_revision integer,
        kind text, kind_version integer, actor_type text, actor_id uuid, entity_ref jsonb,
        payload jsonb, cause_event_id uuid, git_ref text
      )`;
      await admin`INSERT INTO ${ns}.rules VALUES (${ruleId}, '{}'::jsonb)`;

      holding = holder.begin(async (tx) => {
        await tx`SELECT set_config('search_path', ${`${schemaName},public`}, true)`;
        await tx`UPDATE rules SET hook_design = '{"author_intents":["invalid"]}'::jsonb WHERE id=${ruleId}`;
        signalLocked();
        await gate;
      });
      await Promise.race([
        locked,
        holding.then(() => {
          throw new Error("持锁事务提前结束");
        })
      ]);
      let backendPid = 0;
      attempt = migrator
        .begin(async (tx) => {
          await tx`SELECT set_config('search_path', ${`${schemaName},public`}, true)`;
          const [row] = await tx<{ pid: number }[]>`SELECT pg_backend_pid() AS pid`;
          if (row === undefined) throw new Error("无法读取迁移连接 PID");
          backendPid = row.pid;
          await checkReviewUpgrade(tx);
          await tx.unsafe(migration).simple();
        })
        .then(
          () => ({ ok: true as const }),
          (error: unknown) => ({ ok: false as const, error })
        );
      let waiting = false;
      for (let index = 0; index < 100 && !waiting; index += 1) {
        if (backendPid !== 0) {
          const [row] = await observer<{ blocked: boolean }[]>`
            SELECT wait_event_type='Lock' AS blocked FROM pg_stat_activity WHERE pid=${backendPid}`;
          waiting = row?.blocked === true;
        }
        if (!waiting) await new Promise((resolve) => setTimeout(resolve, 30));
      }
      expect(waiting).toBe(true);
      release();
      await holding;
      const outcome = await attempt;
      expect(outcome.ok).toBe(false);
      if (!outcome.ok) expect(String(outcome.error)).toContain(`rule=${ruleId}`);
      const [row] = await observer<{ table: string | null }[]>`
        SELECT to_regclass(${`${schemaName}.legacy_review_unresolved`})::text AS table`;
      expect(row?.table).toBeNull();
    } finally {
      release();
      await Promise.allSettled([holding, attempt].filter((promise) => promise !== undefined));
      const closed = await Promise.allSettled([holder.end(), migrator.end(), observer.end()]);
      if (schemaCreated) await admin`DROP SCHEMA ${ns} CASCADE`;
      for (const result of closed) if (result.status === "rejected") throw result.reason;
    }
  });
});
