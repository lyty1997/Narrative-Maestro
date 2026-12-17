/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：验证 PostgreSQL 的 L2 三列约束、Drizzle 镜像和历史草稿升级回滚。
 */

import { readFileSync } from "node:fs";

import { getTableConfig, PgDialect } from "drizzle-orm/pg-core";
import postgres from "postgres";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { createUuidV7 } from "@narrative-maestro/shared";

import { chapters } from "../../packages/core/src/db/schema.ts";

const constraint = "chapters_draft_consistency";
const migration = "packages/core/migrations/0022_chapter_draft_consistency";
const session = createUuidV7();
const updated = new Date("2026-01-02T03:04:05.000Z");
const violation = { code: "23514", constraint_name: constraint };
let admin: postgres.Sql;

beforeAll(() => {
  const url = process.env["DATABASE_URL"];
  if (!url) throw new Error("测试需要隔离数据库的管理连接");
  admin = postgres(url, { max: 1, onnotice: () => undefined });
});

afterAll(async () => {
  await admin.end();
});

describe("#201 L2 草稿三列一致性", () => {
  it("fresh 目录中有已验证 CHECK，Drizzle 声明指向同一组三列", async () => {
    const rows = await admin<{ convalidated: boolean; definition: string }[]>`
      SELECT convalidated, pg_get_constraintdef(oid) AS definition FROM pg_constraint
      WHERE conrelid='public.chapters'::regclass AND conname=${constraint} AND contype='c'
    `;
    expect(rows).toHaveLength(1);
    expect(rows[0]?.convalidated).toBe(true);
    expect(rows[0]?.definition).toContain(
      "num_nonnulls(draft_content_temp, draft_session_id, draft_updated_at)"
    );
    const check = getTableConfig(chapters).checks.find((item) => item.name === constraint);
    if (!check) throw new Error("缺少 Drizzle L2 CHECK");
    expect(new PgDialect().sqlToQuery(check.value).sql).toBe(
      'num_nonnulls("chapters"."draft_content_temp", "chapters"."draft_session_id", "chapters"."draft_updated_at") IN (0, 3)'
    );
    expect(chapters.draftRevision).toMatchObject({ default: 1, notNull: true });
  });

  it("数据库接受规范空值、正文和空串，逐一拒绝六种部分 NULL 且不留下写入", async () => {
    await admin.begin(async (tx) => {
      // 复制真实 CHECK、默认值和路径生成表达式。临时表没有建章触发器，显式给出目录位置。
      await tx`CREATE TEMP TABLE draft_probe (LIKE public.chapters INCLUDING CONSTRAINTS INCLUDING DEFAULTS INCLUDING GENERATED) ON COMMIT DROP`;
      await tx`INSERT INTO draft_probe(id,tenant_id,project_id,volume_id,chapter_number,catalog_position,title)
        VALUES (gen_random_uuid(),gen_random_uuid(),gen_random_uuid(),gen_random_uuid(),1,1,'测试')`;
      const read = () =>
        tx`SELECT draft_content_temp, draft_session_id, draft_updated_at, draft_revision FROM draft_probe`;
      const empty = await read();
      expect(empty).toMatchObject([
        { draft_content_temp: null, draft_session_id: null, draft_updated_at: null, draft_revision: 1 }
      ]);
      for (const content of ["正文", ""]) {
        await tx`UPDATE draft_probe SET draft_content_temp=${content}, draft_session_id=${session}, draft_updated_at=${updated}`;
        expect(await read()).toMatchObject([
          { draft_content_temp: content, draft_session_id: session, draft_updated_at: updated }
        ]);
      }
      const before = await read();
      for (let mask = 1; mask < 7; mask++) {
        await expect(
          tx.savepoint(
            (sp) => sp`UPDATE draft_probe SET draft_content_temp=${mask & 4 ? "" : null},
          draft_session_id=${mask & 2 ? session : null}, draft_updated_at=${mask & 1 ? updated : null}`
          )
        ).rejects.toMatchObject(violation);
        expect(await read()).toEqual(before);
      }
      await tx`UPDATE draft_probe SET draft_content_temp=NULL, draft_session_id=NULL, draft_updated_at=NULL`;
      expect(await read()).toEqual(empty);
    });
  });

  it("旧发布三种残留归一，合法草稿和草稿版本在 up/down/up 中原样保留", async () => {
    await admin.begin(async (tx) => {
      const up = readFileSync(migration + ".sql", "utf8");
      const down = readFileSync(migration + ".down.sql", "utf8");
      await tx`CREATE TEMP TABLE chapters (draft_revision integer PRIMARY KEY, draft_content_temp text,
        draft_session_id uuid, draft_updated_at timestamptz) ON COMMIT DROP`;
      await tx`SET LOCAL search_path = pg_temp`;
      await tx`INSERT INTO chapters VALUES
        (2,NULL,${session},NULL),(3,NULL,NULL,${updated}),(4,NULL,${session},${updated}),
        (5,'',${session},${updated}),(6,'保留',${session},${updated})`;
      const read = () => tx`SELECT * FROM chapters ORDER BY draft_revision`;
      const expected = [
        ...[2, 3, 4].map((draft_revision) => ({
          draft_revision,
          draft_content_temp: null,
          draft_session_id: null,
          draft_updated_at: null
        })),
        { draft_revision: 5, draft_content_temp: "", draft_session_id: session, draft_updated_at: updated },
        {
          draft_revision: 6,
          draft_content_temp: "保留",
          draft_session_id: session,
          draft_updated_at: updated
        }
      ];
      for (let round = 0; round < 2; round++) {
        await tx.unsafe(up).simple();
        expect(await read()).toEqual(expected);
        await expect(
          tx.savepoint((sp) => sp`UPDATE chapters SET draft_session_id=NULL WHERE draft_revision=5`)
        ).rejects.toMatchObject(violation);
        await tx.unsafe(down).simple();
        expect(await read()).toEqual(expected);
        expect(
          await tx`SELECT 1 FROM pg_constraint WHERE conrelid='pg_temp.chapters'::regclass AND conname=${constraint}`
        ).toHaveLength(0);
      }
    });
  });

  it.each([
    [null, updated],
    [session, null],
    [null, null]
  ] as const)("有正文缺来源时拒绝升级并完整回滚先前清理（样例 %#）", async (id, time) => {
    await admin.begin(async (tx) => {
      await tx`CREATE TEMP TABLE chapters (draft_revision integer PRIMARY KEY, draft_content_temp text,
          draft_session_id uuid, draft_updated_at timestamptz) ON COMMIT DROP`;
      await tx`SET LOCAL search_path = pg_temp`;
      await tx`INSERT INTO chapters VALUES (3,NULL,${session},${updated}),(7,'',${id},${time})`;
      const before = await tx`SELECT * FROM chapters ORDER BY draft_revision`;
      await expect(
        tx.savepoint((sp) => sp.unsafe(readFileSync(migration + ".sql", "utf8")).simple())
      ).rejects.toMatchObject(violation);
      expect(await tx`SELECT * FROM chapters ORDER BY draft_revision`).toEqual(before);
      expect(
        await tx`SELECT 1 FROM pg_constraint WHERE conrelid='pg_temp.chapters'::regclass
          AND conname=${constraint}`
      ).toHaveLength(0);
    });
  });
});

describe("#329 草稿来源", () => {
  it("实际约束接受已知空引用与未知旧稿，拒绝所有部分缺失和无效字段", async () => {
    const name = "chapters_draft_base_consistency";
    expect(getTableConfig(chapters).checks.some((item) => item.name === name)).toBe(true);
    await admin.begin(async (tx) => {
      await tx`CREATE TEMP TABLE origin_probe (LIKE public.chapters INCLUDING CONSTRAINTS INCLUDING DEFAULTS INCLUDING GENERATED) ON COMMIT DROP`;
      await tx`INSERT INTO origin_probe(id,tenant_id,project_id,volume_id,chapter_number,catalog_position,title,revision,git_ref)
        VALUES (gen_random_uuid(),gen_random_uuid(),gen_random_uuid(),gen_random_uuid(),1,1,'测试',8,'abcdef1')`;
      const reject = async (revision: number | null, ref: string | null) => {
        await expect(
          tx.savepoint(
            (sp) => sp`UPDATE origin_probe
          SET draft_base_chapter_revision=${revision}, draft_base_git_ref=${ref}`
          )
        ).rejects.toMatchObject({ code: "23514", constraint_name: name });
      };
      await reject(7, null);
      await reject(7, "abcdef1");
      await reject(null, "abcdef1");
      await tx`UPDATE origin_probe SET draft_content_temp='',draft_session_id=${session},draft_updated_at=${updated}`;
      for (const [rev, ref] of [
        [null, "abcdef1"],
        [0, null],
        [-1, null],
        [1, ""],
        [1, "a".repeat(6)],
        [1, "a".repeat(65)],
        [1, "abcdegg"],
        [1, "abcdef1\n"]
      ] as const)
        await reject(rev, ref);
      for (const ref of [null, "ABCdef0", "a".repeat(64)]) {
        const result =
          await tx`UPDATE origin_probe SET draft_base_chapter_revision=7,draft_base_git_ref=${ref}
          RETURNING draft_content_temp,draft_base_chapter_revision,draft_base_git_ref`;
        expect(result).toEqual([
          { draft_content_temp: "", draft_base_chapter_revision: 7, draft_base_git_ref: ref }
        ]);
      }
    });
  });

  it("有未排空的章节访问时立即拒绝升级", async () => {
    const url = process.env["DATABASE_URL"];
    if (!url) throw new Error("缺隔离库");
    const other = postgres(url, { max: 1, connection: { statement_timeout: 3000 } });
    try {
      await admin.begin(async (tx) => {
        await tx`SELECT 1 FROM public.chapters LIMIT 0`;
        const upgrade = readFileSync("packages/core/migrations/0023_chapter_draft_base.sql", "utf8");
        await expect(other.begin((sp) => sp.unsafe(upgrade).simple())).rejects.toMatchObject({
          code: "55P03"
        });
      });
    } finally {
      await other.end();
    }
  });
});
