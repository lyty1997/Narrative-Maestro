/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：在已核验的运行器临时库与专属 Gitea 仓预置一章，正常保存工作稿并比对全文、版本和费用。
 */

import assert from "node:assert/strict";
import { createGiteaClient, sha256Hex } from "@narrative-maestro/core";
import {
  ChapterResourceSchema,
  type CliHistory,
  DraftPatchRequestSchema,
  DraftResourceSchema,
  createUuidV7
} from "@narrative-maestro/shared";
import type { APIRequestContext } from "playwright-core";
import postgres from "postgres";
import { z } from "zod";
import { parseTestDatabaseUrl, verifyTestAdmin } from "../lib/test-database-target.ts";
import { env } from "./cli-browser.ts";
import { author } from "./cli-author.ts";

const published = "雨夜，驿站收到一封没有署名的信。\n天明前，信已送往渡口。\n";
export const chapterTitle = "渡口来信";
export async function useSample(
  request: APIRequestContext,
  title: string,
  work: (book: SampleBook) => Promise<void>
) {
  const settings = z
    .object({ DATABASE_URL: z.string().min(1), NM_TEST_CLUSTER_ID: z.string().regex(/^\d+$/u) })
    .parse(process.env);
  const address = parseTestDatabaseUrl(settings.DATABASE_URL, "CLI 隔离联验");
  const expected = {
    database: new URL(env.database).pathname.slice(1),
    user: decodeURIComponent(address.username),
    marker: env.marker,
    clusterId: settings.NM_TEST_CLUSTER_ID
  };
  assert.equal(address.pathname, "/" + expected.database);
  const sql = postgres(address.href, { max: 1, onnotice: () => undefined });
  try {
    const book = await prepare(request, title, sql, expected);
    await work(book);
  } finally {
    await sql.end({ timeout: 5 });
  }
}

export type SampleBook = Awaited<ReturnType<typeof prepare>>;
async function prepare(
  request: APIRequestContext,
  title: string,
  sql: postgres.Sql,
  expected: Required<Parameters<typeof verifyTestAdmin>[1]>
) {
  const guard = async (tx: postgres.TransactionSql) => verifyTestAdmin(tx, expected);
  await sql.begin(guard);
  const a = await author(request, title);
  const id = a.project.id;
  // 模拟一本已带历史版本的书，跳过会调模型的灵感准备和生成步骤。仅在核验过的同一事务内造数。
  await sql.begin(async (tx) => {
    await guard(tx);
    const changed =
      await tx`UPDATE projects SET status='OUTLINE' WHERE id=${id} AND status='INSPIRATION' RETURNING id`;
    assert.equal(changed.length, 1);
  });
  const chapter = ChapterResourceSchema.parse(
    await a.post(a.path + "/chapters", "chapter.create", { chapter_number: 1, title: chapterTitle })
  );
  assert.equal(chapter.project_id, id);
  const git = createGiteaClient(env.git),
    gitRepoPath = "repos/" + id,
    filePath = "chapters/v01/ch001.md";
  const { sha } = await git.commitFile({
    gitRepoPath,
    filePath,
    content: published,
    contentHash: sha256Hex(published),
    expectedBaseGitRef: null,
    author: { name: "隔离样书作者", email: "fiction@example.test" },
    message: "[author] 保存隔离旧稿"
  });
  const chapterId = chapter.id;
  await sql.begin(async (tx) => {
    await guard(tx);
    const changed = await tx`UPDATE chapters SET status='APPROVED',git_ref=${sha}
        WHERE id=${chapterId} AND project_id=${id} AND git_ref IS NULL AND status='BACKLOG' RETURNING id`;
    assert.equal(changed.length, 1);
    const version =
      await tx`INSERT INTO chapter_versions(id,tenant_id,project_id,chapter_id,git_ref,source,created_by_user_id)
      SELECT ${createUuidV7()},p.tenant_id,p.id,${chapterId},${sha},'author',t.user_id
        FROM projects p JOIN tenant_members t ON t.tenant_id=p.tenant_id WHERE p.id=${id} AND t.role='owner' RETURNING id`;
    assert.equal(version.length, 1);
  });
  const url = "/api/v1/chapters/" + chapterId;
  async function draft() {
    const response = await request.get(url + "/draft");
    assert.equal(response.status(), 200);
    return z.object({ data: DraftResourceSchema }).parse(await response.json()).data;
  }
  async function save(content: string) {
    const original = await draft();
    const data = DraftPatchRequestSchema.parse({
      chapter_revision: chapter.revision,
      draft_revision: original.draft_revision,
      base_git_ref: sha,
      draft_content_temp: content,
      draft_session_id: createUuidV7(),
      client_updated_at: new Date().toISOString()
    });
    const {
      data: { csrf_token }
    } = z
      .object({ data: z.object({ csrf_token: z.string().min(1) }) })
      .parse(await (await request.get("/api/auth/csrf")).json());
    const response = await request.patch(url + "/draft", { headers: { "X-CSRF-Token": csrf_token }, data });
    assert.equal(response.status(), 200);
    const current = await draft();
    assert.equal(current.draft_revision, original.draft_revision + 1);
    assert.ok(current.draft_content_temp === content && current.draft_base_git_ref === sha);
    return current.draft_revision;
  }
  async function audit() {
    // 检查整座临时库，避免另一账号或未挂项目的调用、预留被本书过滤掉。
    const snapshot = await sql.begin(async (tx) => {
      await guard(tx);
      const [row] = await tx`SELECT encode(sha256(convert_to(to_jsonb(c)::text,'UTF8')),'hex') AS chapter,
        encode(sha256(convert_to(to_jsonb(v)::text,'UTF8')),'hex') AS version,
        (SELECT count(*)::int FROM chapter_versions WHERE project_id=c.project_id) AS versions,
        (SELECT count(*)::int FROM review_reports) AS reports,
        (SELECT count(*)::int FROM auto_review_scan_workset) AS jobs,
        (SELECT count(*)::int FROM llm_usage_events) AS usage,
        (SELECT count(*)::int FROM quota_monthly_buckets) AS quota,
        (SELECT count(*)::int FROM event_store WHERE kind IN ('review.user_decided','review.report_created')) AS decisions,
        (SELECT count(*)::int FROM conversation_messages WHERE project_id=c.project_id) AS messages,
        (SELECT count(*)::int FROM cli_director_turns WHERE project_id=c.project_id AND reply_operation_id IS NULL) AS pending,
        (SELECT count(*)::int FROM cli_contributions WHERE project_id<>c.project_id) AS other_books
        FROM chapters c JOIN chapter_versions v ON v.chapter_id=c.id AND v.git_ref=c.git_ref
        WHERE c.id=${chapterId} AND c.project_id=${id} AND c.git_ref=${sha} AND c.status='APPROVED'`;
      const rows =
        await tx`SELECT id,kind,operation_id,source,project_id,basis_id,encode(sha256(convert_to(body,'UTF8')),'hex') AS digest
        FROM cli_contributions WHERE project_id=${id} ORDER BY id`;
      return {
        ...z
          .strictObject({
            chapter: z.string(),
            version: z.string(),
            versions: z.literal(1),
            reports: z.literal(0),
            jobs: z.literal(0),
            usage: z.literal(0),
            quota: z.literal(0),
            decisions: z.literal(0),
            other_books: z.number(),
            messages: z.number(),
            pending: z.number()
          })
          .parse(row),
        results: z
          .array(
            z.strictObject({
              id: z.uuid(),
              kind: z.string(),
              operation_id: z.uuid(),
              source: z.literal("external_cli"),
              project_id: z.literal(id),
              basis_id: z.uuid(),
              digest: z.string()
            })
          )
          .parse(rows)
      };
    });
    const file = await git.getFile(gitRepoPath, filePath, "main");
    assert.ok(
      file?.content === published && file.lastCommitSha === sha,
      "Git 中的原文或最后修改记录发生变化"
    );
    return snapshot;
  }
  async function verifyConversation(messages: CliHistory["messages"]) {
    await sql.begin(async (tx) => {
      await guard(tx);
      const heads = await tx`SELECT id,revision,last_message_id FROM conversations WHERE project_id=${id}`;
      assert.equal(heads.length, 1);
      const [head] = heads;
      assert.ok(
        head?.["revision"] === messages.length && head["last_message_id"] === (messages.at(-1)?.id ?? null),
        "主会话版本或末条消息不符"
      );
      const history = await tx`SELECT m.id,m.sequence,m.role,m.reply_to_message_id,
         encode(sha256(convert_to(m.content,'UTF8')),'hex') AS digest,t.source,t.executor
         FROM conversation_messages m JOIN cli_director_turns t
         ON t.conversation_id=m.conversation_id AND t.project_id=m.project_id AND t.id=m.task_id
           AND m.id IN (t.user_message_id,t.assistant_message_id)
         WHERE m.project_id=${id} AND m.conversation_id=${String(head["id"])} ORDER BY m.sequence`;
      assert.deepEqual(
        Array.from(history),
        messages.map(({ content, ...message }) => ({ ...message, digest: sha256Hex(content) }))
      );
    });
  }
  async function approveOriginal() {
    return sql.begin(async (tx) => {
      await guard(tx);
      const decision = createUuidV7();
      const created =
        await tx`INSERT INTO chapter_decisions(id,tenant_id,project_id,chapter_id,user_id,version_id,git_ref,mode)
      SELECT ${decision},tenant_id,project_id,chapter_id,created_by_user_id,id,git_ref,'direct' FROM chapter_versions
      WHERE chapter_id=${chapterId} AND project_id=${id} AND git_ref=${sha} RETURNING id`;
      assert.equal(created.length, 1);
      return decision;
    });
  }
  async function adoptions() {
    return sql.begin(async (tx) => {
      await guard(tx);
      const rows = await tx`SELECT id,writing_id,cli_contribution_id,before_version_id,result_revision
        FROM draft_adoptions WHERE chapter_id=${chapterId} ORDER BY result_revision`;
      return Array.from(rows);
    });
  }
  // 仅在本轮归属已核实的隔离库预置升级前存量，沿用本书本人原登录和原截止。
  // 不从浏览器读取登录凭据，也不向业务端提供任何旧许可签发入口。
  async function historicalCatalog(grantId: string, code: string, second?: string) {
    return sql.begin(async (tx) => {
      await guard(tx);
      const historyId = createUuidV7();
      const changed = await tx`INSERT INTO cli_catalog_grants
          (id,tenant_id,user_id,pair_code,session_digest,project_ids,created_at,expires_at)
        SELECT ${historyId},g.tenant_id,g.user_id,${code},g.session_digest,
          CASE WHEN ${second ?? null}::uuid IS NULL THEN ARRAY[g.project_id]
               ELSE ARRAY[g.project_id,${second ?? null}::uuid] END,
          g.created_at,g.expires_at
        FROM cli_grants g
        WHERE g.id=${grantId} AND g.project_id=${id} AND g.period_kind='legacy'
          AND g.revoked_at IS NULL AND g.expires_at>clock_timestamp()
          AND (${second ?? null}::uuid IS NULL OR EXISTS(
            SELECT FROM projects p WHERE p.tenant_id=g.tenant_id AND p.id=${second ?? null}::uuid
                AND p.id<>g.project_id AND p.deleted_at IS NULL))
        RETURNING id`;
      assert.equal(changed.length, 1);
      return historyId;
    });
  }
  // 与受控浏览器同步推进样书里指定授权的年龄。不开生产计时后门，不改系统时钟。
  async function ageGrant(grantId: string, minutes: number): Promise<void> {
    await sql.begin(async (tx) => {
      await guard(tx);
      const changed = await tx`UPDATE cli_grants
        SET created_at=created_at-${minutes}*interval '1 minute',
            last_author_activity_at=last_author_activity_at-${minutes}*interval '1 minute',
            expires_at=expires_at-${minutes}*interval '1 minute'
        WHERE id=${grantId} AND project_id=${id} RETURNING id`;
      assert.equal(changed.length, 1);
    });
  }
  return {
    id,
    path: a.path,
    post: a.post,
    ageGrant,
    historicalCatalog,
    url,
    chapterId,
    draft,
    save,
    audit,
    verifyConversation,
    approveOriginal,
    adoptions
  };
}
