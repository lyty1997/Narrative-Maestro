/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：在 PostgreSQL 验证审核基线迁移的历史 REVIEWING 防线。
 */
import { readFileSync } from "node:fs";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { createDbClient, loadDbPoolConfigFromEnv } from "@narrative-maestro/core";
import type { DbClient } from "@narrative-maestro/core";
import { createUuidV7 } from "@narrative-maestro/shared";

let client: DbClient;
const migration = readFileSync("packages/core/migrations/0014_review_report_basis.sql", "utf8");
const guardEnd = migration.indexOf("\n$$;");
if (guardEnd < 0) throw new Error("审核基线迁移缺少 REVIEWING guard");
const guard = migration.slice(0, guardEnd + "\n$$;".length);

beforeAll(async () => {
  client = await createDbClient(loadDbPoolConfigFromEnv(process.env));
});
afterAll(async () => {
  await client.close();
});

async function runGuard(mode: "valid" | "missing" | "invalid_basis" | "later_invalid"): Promise<void> {
  const tenantId = createUuidV7();
  const projectId = createUuidV7();
  const chapterId = createUuidV7();
  const userId = createUuidV7();
  const ruleId = createUuidV7();
  const causeId = createUuidV7();
  const requestId = createUuidV7();
  await client.system.begin(async (sql) => {
    // 临时表只遮蔽此事务中的生产表，执行的 guard 本身直接取自真实 migration。
    await sql`create temporary table chapters (
      id uuid, tenant_id uuid, project_id uuid, status text, deleted_at timestamptz, revision integer, git_ref text
    ) on commit drop`;
    await sql`create temporary table tenant_members (tenant_id uuid, user_id uuid) on commit drop`;
    await sql`create temporary table event_store (
      event_id uuid, tenant_id uuid, project_id uuid, stream_id text, stream_revision integer,
      kind text, kind_version integer, actor_type text, actor_id uuid, entity_ref jsonb,
      payload jsonb, cause_event_id uuid, git_ref text
    ) on commit drop`;
    await sql`insert into chapters values (${chapterId}, ${tenantId}, ${projectId}, 'REVIEWING', null, 3, 'abcdef123')`;
    await sql`insert into tenant_members values (${tenantId}, ${userId})`;
    if (mode !== "missing") {
      const stream = `chapter:${chapterId}`;
      const entity = JSON.stringify({ kind: "chapter", id: chapterId });
      const payload = JSON.stringify({
        chapter_id: chapterId,
        chapter_revision: 3,
        git_ref: "abcdef123",
        round: "textual",
        source: "author_publish",
        requested_by_user_id: userId,
        review_basis:
          mode === "invalid_basis"
            ? {}
            : {
                v: 1,
                rule_id: ruleId,
                rule_revision: 1,
                detailed_outline: "冻结细纲",
                writing_constraints: {},
                hook_design: {},
                author_intent_ids: []
              }
      });
      await sql`insert into event_store values (
        ${causeId}, ${tenantId}, ${projectId}, ${stream}, 1, 'chapter.published', 1,
        'user', ${userId}, ${entity}::text::jsonb, '{}'::jsonb, null, 'abcdef123'
      )`;
      await sql`insert into event_store values (
        ${requestId}, ${tenantId}, ${projectId}, ${stream}, 2, 'review.auto_requested', 1,
        'system', null, ${entity}::text::jsonb, ${payload}::text::jsonb, ${causeId}, 'abcdef123'
      )`;
      if (mode === "later_invalid") {
        await sql`insert into event_store values (
          ${createUuidV7()}, ${tenantId}, ${projectId}, ${stream}, 3, 'review.auto_requested', 1,
          'system', null, ${entity}::text::jsonb, '{}'::jsonb, ${causeId}, 'abcdef123'
        )`;
      }
    }
    await sql.unsafe(guard);
  });
}

describe("0014 REVIEWING 迁移防线", () => {
  it("合法的最新冻结请求允许迁移", async () => {
    await expect(runGuard("valid")).resolves.toBeUndefined();
  });
  it.each(["missing", "invalid_basis", "later_invalid"] as const)(
    "%s 不得把无效或较旧请求冒充最新合法基线",
    async (mode) => {
      await expect(runGuard(mode)).rejects.toThrow("REVIEWING chapters without a frozen auto-review request");
    }
  );
});
